import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AttachmentRef, HistoryEntry } from '../core/types.js';

export interface ClaudeSessionCandidate {
  client: 'claude-code';
  sessionId: string;
  transcriptPath: string;
  cwd?: string;
  mtimeMs: number;
}

/**
 * Claude Code encodes project directory paths by replacing non-alphanumeric chars
 * (e.g. `/`, `.`, `_`) with `-`.
 */
export function encodeClaudeProjectDir(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9-]/g, '-');
}

export function getDefaultClaudeProjectsDir(): string {
  return path.join(os.homedir(), '.claude', 'projects');
}

function peekClaudeJsonlCwd(filePath: string): string | undefined {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(16 * 1024);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, bytesRead).toString('utf8');
      for (const line of head.split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (typeof obj['cwd'] === 'string' && obj['cwd'].trim()) {
            return path.resolve(obj['cwd']);
          }
        } catch {
          // ignore partial trailing line
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // ignore read error
  }
  return undefined;
}

/**
 * Discovers Claude Code session JSONL files matching `cwd`, newest first.
 * Excludes subagent files under `subagents/`.
 */
export function discoverClaudeSessions(
  cwd: string,
  projectsDir: string = getDefaultClaudeProjectsDir(),
): ClaudeSessionCandidate[] {
  if (!fs.existsSync(projectsDir)) return [];
  const resolvedCwd = path.resolve(cwd);
  const encoded = encodeClaudeProjectDir(resolvedCwd);
  const candidateDirs: string[] = [];

  const exactDir = path.join(projectsDir, encoded);
  if (fs.existsSync(exactDir) && fs.statSync(exactDir).isDirectory()) {
    candidateDirs.push(exactDir);
  } else {
    // Fallback: scan recently modified project dirs in case encoding differs slightly
    try {
      const dirents = fs.readdirSync(projectsDir, { withFileTypes: true });
      for (const d of dirents) {
        if (d.isDirectory()) {
          candidateDirs.push(path.join(projectsDir, d.name));
        }
      }
    } catch {
      return [];
    }
  }

  const results: ClaudeSessionCandidate[] = [];
  for (const dir of candidateDirs) {
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      if (f.name.startsWith('agent-')) continue;
      const fullPath = path.join(dir, f.name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.size === 0) continue;

      const fileCwd = dir === exactDir ? resolvedCwd : peekClaudeJsonlCwd(fullPath);
      if (dir !== exactDir && fileCwd !== resolvedCwd) continue;

      results.push({
        client: 'claude-code',
        sessionId: path.basename(f.name, '.jsonl'),
        transcriptPath: fullPath,
        cwd: fileCwd,
        mtimeMs: stat.mtimeMs,
      });
    }
  }

  return results.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

const CLAUDE_COMPACT_BOILERPLATE_PREFIX =
  'this session is being continued from a previous conversation that ran out of context.';

function isClaudeCompactionBoilerplate(text: string): boolean {
  return text.trimStart().toLowerCase().startsWith(CLAUDE_COMPACT_BOILERPLATE_PREFIX);
}

/**
 * Parses a Claude Code append-only `.jsonl` transcript into HistoryEntry[].
 * Preserves all turns before compaction while skipping compact summaries and sidechains.
 */
export function parseClaudeJsonl(rawContent: string): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  const toolNameByUseId = new Map<string, string>();
  const lines = rawContent.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;

    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (record['isSidechain'] === true) continue;
    if (record['isMeta'] === true) continue;
    if (record['isCompactSummary'] === true) continue;
    if (record['isVisibleInTranscriptOnly'] === true) continue;

    const type = String(record['type'] ?? '').toLowerCase();
    if (type !== 'user' && type !== 'assistant') continue;

    const msg = record['message'] as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object') continue;

    const id = String(record['uuid'] ?? msg['id'] ?? `claude-${i + 1}`);
    const timestamp =
      typeof record['timestamp'] === 'string' || typeof record['timestamp'] === 'number'
        ? record['timestamp']
        : undefined;
    const content = msg['content'];

    if (typeof content === 'string') {
      if (content.trim()) {
        if (type === 'user' && isClaudeCompactionBoilerplate(content)) continue;
        entries.push({
          id,
          role: type === 'user' ? 'user' : 'assistant',
          content,
          timestamp,
        });
      }
      continue;
    }

    if (!Array.isArray(content)) continue;

    const textBlocks: string[] = [];
    const attachments: AttachmentRef[] = [];

    for (let bIdx = 0; bIdx < content.length; bIdx++) {
      const block = content[bIdx] as Record<string, unknown> | undefined;
      if (!block || typeof block !== 'object') continue;
      const bType = String(block['type'] ?? '').toLowerCase();

      if (bType === 'text' && typeof block['text'] === 'string') {
        if (block['text'].trim()) textBlocks.push(block['text']);
      } else if (bType === 'image') {
        const source = block['source'] as Record<string, unknown> | undefined;
        const data = typeof source?.['data'] === 'string' ? source['data'] : undefined;
        attachments.push({
          kind: 'image',
          mimeType: typeof source?.['media_type'] === 'string' ? source['media_type'] : 'image/unknown',
          data,
          byteLength: data ? Math.floor((data.length * 3) / 4) : undefined,
        });
      } else if (bType === 'document') {
        const source = block['source'] as Record<string, unknown> | undefined;
        const data = typeof source?.['data'] === 'string' ? source['data'] : undefined;
        attachments.push({
          kind: 'document',
          mimeType: typeof source?.['media_type'] === 'string' ? source['media_type'] : 'application/octet-stream',
          data,
          byteLength: data ? Math.floor((data.length * 3) / 4) : undefined,
        });
      } else if (bType === 'tool_use') {
        const useId = typeof block['id'] === 'string' ? block['id'] : '';
        const name = typeof block['name'] === 'string' ? block['name'] : 'tool';
        if (useId) toolNameByUseId.set(useId, name);
        if (name !== 'ask_context') {
          const inputPreview =
            block['input'] !== undefined ? JSON.stringify(block['input']).slice(0, 300) : '';
          textBlocks.push(`[tool_call: ${name}(${inputPreview})]`);
        }
      } else if (bType === 'tool_result') {
        const useId = typeof block['tool_use_id'] === 'string' ? block['tool_use_id'] : '';
        const toolName = toolNameByUseId.get(useId) ?? 'tool';
        const rawResult = block['content'];
        let resultText = '';
        if (typeof rawResult === 'string') {
          resultText = rawResult;
        } else if (Array.isArray(rawResult)) {
          resultText = rawResult
            .map((r) =>
              r && typeof r === 'object' && typeof (r as Record<string, unknown>)['text'] === 'string'
                ? String((r as Record<string, unknown>)['text'])
                : '',
            )
            .filter(Boolean)
            .join('\n');
        }
        if (resultText.trim()) {
          entries.push({
            id: `${id}:tr:${bIdx}`,
            role: 'tool',
            toolName,
            toolCallId: useId || undefined,
            content: resultText,
            timestamp,
          });
        }
      }
    }

    if (textBlocks.length > 0 || attachments.length > 0) {
      const joined = textBlocks.join('\n');
      if (type === 'user' && attachments.length === 0 && isClaudeCompactionBoilerplate(joined)) {
        continue;
      }
      entries.push({
        id,
        role: type === 'user' ? 'user' : 'assistant',
        content: joined,
        attachments: attachments.length > 0 ? attachments : undefined,
        timestamp,
      });
    }
  }

  return entries;
}

export function readClaudeTranscriptFile(filePath: string): HistoryEntry[] {
  return parseClaudeJsonl(fs.readFileSync(filePath, 'utf8'));
}
