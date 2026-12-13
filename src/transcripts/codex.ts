import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AttachmentRef, HistoryEntry, HistoryRole } from '../core/types.js';

export interface CodexSessionCandidate {
  client: 'codex';
  sessionId: string;
  transcriptPath: string;
  cwd?: string;
  mtimeMs: number;
}

export function getDefaultCodexSessionsDir(): string {
  const codexHome = process.env['CODEX_HOME'];
  if (codexHome && codexHome.trim()) {
    return path.join(codexHome, 'sessions');
  }
  return path.join(os.homedir(), '.codex', 'sessions');
}

function collectJsonlFiles(dir: string, out: Array<{ path: string; mtimeMs: number }>, depth = 0): void {
  if (depth > 5 || !fs.existsSync(dir)) return;
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of dirents) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) {
      collectJsonlFiles(full, out, depth + 1);
    } else if (d.isFile() && d.name.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(full);
        if (st.size > 0) out.push({ path: full, mtimeMs: st.mtimeMs });
      } catch {
        // ignore unreadable file
      }
    }
  }
}

function peekCodexMeta(filePath: string): { id?: string; cwd?: string } {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(16 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, n).toString('utf8');
      for (const line of head.split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (obj['type'] === 'session_meta' && obj['payload'] && typeof obj['payload'] === 'object') {
            const p = obj['payload'] as Record<string, unknown>;
            return {
              id: typeof p['id'] === 'string' ? p['id'] : undefined,
              cwd: typeof p['cwd'] === 'string' ? path.resolve(p['cwd']) : undefined,
            };
          }
          if (typeof obj['cwd'] === 'string') {
            return {
              id: typeof obj['id'] === 'string' ? obj['id'] : undefined,
              cwd: path.resolve(obj['cwd']),
            };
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
  return {};
}

/**
 * Discovers Codex CLI rollout JSONL logs matching `cwd`, newest first.
 */
export function discoverCodexSessions(
  cwd: string,
  sessionsDir: string = getDefaultCodexSessionsDir(),
): CodexSessionCandidate[] {
  const files: Array<{ path: string; mtimeMs: number }> = [];
  collectJsonlFiles(sessionsDir, files);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const resolvedCwd = path.resolve(cwd);
  const results: CodexSessionCandidate[] = [];

  // Only inspect the most recent 60 rollout files to stay instant
  for (const file of files.slice(0, 60)) {
    const meta = peekCodexMeta(file.path);
    if (meta.cwd && meta.cwd !== resolvedCwd) continue;
    if (!meta.cwd) continue;
    results.push({
      client: 'codex',
      sessionId: meta.id ?? path.basename(file.path, '.jsonl'),
      transcriptPath: file.path,
      cwd: meta.cwd,
      mtimeMs: file.mtimeMs,
    });
  }

  return results;
}

function extractCodexMessageParts(content: unknown): {
  text: string;
  attachments: AttachmentRef[];
} {
  const attachments: AttachmentRef[] = [];
  if (typeof content === 'string') {
    return { text: content, attachments };
  }
  if (!Array.isArray(content)) return { text: '', attachments };

  const texts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const type = String(obj['type'] ?? '').toLowerCase();
    if (
      (type === 'input_text' || type === 'output_text' || type === 'text') &&
      typeof obj['text'] === 'string'
    ) {
      if (obj['text'].trim()) texts.push(obj['text']);
    } else if (type === 'input_image' || type === 'image' || type === 'image_url') {
      const data =
        typeof obj['image_url'] === 'string'
          ? obj['image_url']
          : typeof obj['data'] === 'string'
            ? obj['data']
            : undefined;
      attachments.push({
        kind: 'image',
        mimeType: 'image/unknown',
        data,
      });
    }
  }
  return { text: texts.join('\n'), attachments };
}

/**
 * Parses a Codex CLI rollout `.jsonl` transcript into HistoryEntry[].
 * Skips compaction records and developer/system prompts while preserving
 * all original user, assistant, and tool-output items.
 *
 * Modern Codex rollouts write both canonical `response_item` rows and UI-mirror
 * `event_msg` (`user_message` / `agent_message`) rows for the same turn. When any
 * `response_item` is present, we return only `response_item` entries to prevent
 * duplicating every turn; legacy rollouts fall back to `event_msg`.
 */
export function parseCodexJsonl(rawContent: string): HistoryEntry[] {
  const responseEntries: HistoryEntry[] = [];
  const legacyEventEntries: HistoryEntry[] = [];
  const callNameById = new Map<string, string>();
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

    const topType = String(record['type'] ?? '').toLowerCase();
    if (topType === 'compacted' || topType === 'context_compacted' || topType === 'session_meta') {
      continue;
    }

    const timestamp =
      typeof record['timestamp'] === 'string' || typeof record['timestamp'] === 'number'
        ? record['timestamp']
        : undefined;

    if (topType === 'response_item' && record['payload'] && typeof record['payload'] === 'object') {
      const p = record['payload'] as Record<string, unknown>;
      const pType = String(p['type'] ?? '').toLowerCase();
      if (pType === 'compacted' || pType === 'context_compacted') continue;

      if (pType === 'message') {
        const rawRole = String(p['role'] ?? '').toLowerCase();
        if (rawRole === 'developer' || rawRole === 'system') continue;
        const role: HistoryRole = rawRole === 'user' ? 'user' : 'assistant';
        const { text, attachments } = extractCodexMessageParts(p['content']);
        if (!text.trim() && attachments.length === 0) continue;
        responseEntries.push({
          id: String(p['id'] ?? `codex-${i + 1}`),
          role,
          content: text,
          attachments: attachments.length > 0 ? attachments : undefined,
          timestamp,
        });
      } else if (pType === 'function_call' || pType === 'custom_tool_call') {
        const callId = typeof p['call_id'] === 'string' ? p['call_id'] : '';
        const name = typeof p['name'] === 'string' ? p['name'] : 'tool';
        if (callId) callNameById.set(callId, name);
      } else if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
        const callId = typeof p['call_id'] === 'string' ? p['call_id'] : '';
        const toolName = callNameById.get(callId) ?? 'tool';
        const output = typeof p['output'] === 'string' ? p['output'] : JSON.stringify(p['output'] ?? '');
        if (output.trim()) {
          responseEntries.push({
            id: `codex-out-${i + 1}`,
            role: 'tool',
            toolName,
            toolCallId: callId || undefined,
            content: output,
            timestamp,
          });
        }
      }
      continue;
    }

    // Legacy / simplified event_msg records (only used if no response_item rows exist)
    if (topType === 'event_msg' && record['payload'] && typeof record['payload'] === 'object') {
      const p = record['payload'] as Record<string, unknown>;
      const evType = String(p['type'] ?? '').toLowerCase();
      if (evType === 'user_message' && typeof p['message'] === 'string' && p['message'].trim()) {
        legacyEventEntries.push({
          id: `codex-ev-${i + 1}`,
          role: 'user',
          content: p['message'],
          timestamp,
        });
      } else if (
        evType === 'agent_message' &&
        typeof p['message'] === 'string' &&
        p['message'].trim()
      ) {
        legacyEventEntries.push({
          id: `codex-ev-${i + 1}`,
          role: 'assistant',
          content: p['message'],
          timestamp,
        });
      }
    }
  }

  return responseEntries.length > 0 ? responseEntries : legacyEventEntries;
}

export function readCodexTranscriptFile(filePath: string): HistoryEntry[] {
  return parseCodexJsonl(fs.readFileSync(filePath, 'utf8'));
}
