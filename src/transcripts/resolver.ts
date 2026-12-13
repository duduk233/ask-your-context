import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HistoryEntry } from '../core/types.js';
import {
  discoverClaudeSessions,
  getDefaultClaudeProjectsDir,
  readClaudeTranscriptFile,
} from './claude.js';
import {
  discoverCodexSessions,
  getDefaultCodexSessionsDir,
  readCodexTranscriptFile,
} from './codex.js';
import { readAnyTranscriptFile } from './generic.js';
import {
  getDefaultOpenCodeDbPath,
  listOpenCodeSessionsFromDb,
  readOpenCodeSessionFromDb,
} from './opencode-db.js';

export interface ResolvedTranscript {
  source: 'explicit' | 'hook-pointer' | 'claude-code' | 'codex' | 'opencode-db';
  sessionKey: string;
  transcriptPath?: string;
  entries: HistoryEntry[];
}

export interface ResolveTranscriptOptions {
  cwd?: string;
  explicitPath?: string;
  recentHint?: string;
  pointerFilePath?: string;
  claudeProjectsDir?: string;
  codexSessionsDir?: string;
  openCodeDbPath?: string;
  env?: NodeJS.ProcessEnv;
}

interface HookPointerEntry {
  client?: string;
  sessionId?: string;
  transcriptPath?: string;
  cwd?: string;
  updatedAt?: number;
}

export function getDefaultHookPointerPath(): string {
  return path.join(os.tmpdir(), 'ask-your-context-sessions.json');
}

function readHookPointer(cwd: string, pointerFilePath: string): HookPointerEntry | null {
  try {
    if (!fs.existsSync(pointerFilePath)) return null;
    const raw = fs.readFileSync(pointerFilePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, HookPointerEntry>;
    if (!parsed || typeof parsed !== 'object') return null;

    const resolved = path.resolve(cwd);
    const direct = parsed[resolved];
    if (direct?.transcriptPath && fs.existsSync(direct.transcriptPath)) {
      return direct;
    }

    // Match parent directory if MCP was spawned from a subdirectory
    let best: HookPointerEntry | null = null;
    let bestLen = 0;
    for (const [key, val] of Object.entries(parsed)) {
      if (!val?.transcriptPath || !fs.existsSync(val.transcriptPath)) continue;
      if (resolved.startsWith(key + path.sep) && key.length > bestLen) {
        best = val;
        bestLen = key.length;
      }
    }
    return best;
  } catch {
    return null;
  }
}

function readFileTail(filePath: string, maxBytes = 64 * 1024): string {
  try {
    const stat = fs.statSync(filePath);
    const length = Math.min(stat.size, maxBytes);
    const start = Math.max(0, stat.size - length);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, start);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

interface FileCandidate {
  source: 'claude-code' | 'codex';
  sessionId: string;
  transcriptPath: string;
  mtimeMs: number;
}

/**
 * 3-Tier Session Resolver for MCP clients:
 *   Tier 1: Explicit path (option / ASK_CONTEXT_TRANSCRIPT_PATH) or SessionStart hook pointer
 *   Tier 2: Auto-discovery across Claude Code, Codex CLI, and OpenCode SQLite by `cwd`
 *   Tier 3: Multi-window disambiguation using `recentHint` substring match on recent candidates
 */
export async function resolveSessionTranscript(
  options: ResolveTranscriptOptions = {},
): Promise<ResolvedTranscript | null> {
  const env = options.env ?? process.env;
  const cwd = path.resolve(options.cwd ?? process.cwd());

  // Tier 1a: Explicit transcript path
  const explicitPath = options.explicitPath ?? env['ASK_CONTEXT_TRANSCRIPT_PATH'];
  if (explicitPath && fs.existsSync(explicitPath)) {
    return {
      source: 'explicit',
      sessionKey: `file:${path.resolve(explicitPath)}`,
      transcriptPath: path.resolve(explicitPath),
      entries: readAnyTranscriptFile(explicitPath),
    };
  }

  // Tier 1b: SessionStart hook pointer (Claude Code plugin / hook)
  const pointerPath = options.pointerFilePath ?? getDefaultHookPointerPath();
  const pointer = readHookPointer(cwd, pointerPath);
  if (pointer?.transcriptPath) {
    const entries =
      pointer.client === 'claude-code'
        ? readClaudeTranscriptFile(pointer.transcriptPath)
        : readAnyTranscriptFile(pointer.transcriptPath);
    return {
      source: 'hook-pointer',
      sessionKey: pointer.sessionId
        ? `${pointer.client ?? 'hook'}:${pointer.sessionId}`
        : `file:${pointer.transcriptPath}`,
      transcriptPath: pointer.transcriptPath,
      entries,
    };
  }

  // Tier 2: Auto-discover file-backed sessions (Claude Code + Codex CLI)
  const claudeCandidates = discoverClaudeSessions(
    cwd,
    options.claudeProjectsDir ?? getDefaultClaudeProjectsDir(),
  );
  const codexCandidates = discoverCodexSessions(
    cwd,
    options.codexSessionsDir ?? getDefaultCodexSessionsDir(),
  );

  const fileCandidates: FileCandidate[] = [
    ...claudeCandidates.map((c) => ({
      source: 'claude-code' as const,
      sessionId: c.sessionId,
      transcriptPath: c.transcriptPath,
      mtimeMs: c.mtimeMs,
    })),
    ...codexCandidates.map((c) => ({
      source: 'codex' as const,
      sessionId: c.sessionId,
      transcriptPath: c.transcriptPath,
      mtimeMs: c.mtimeMs,
    })),
  ].sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Tier 3: Multi-window disambiguation with `recentHint`
  if (fileCandidates.length > 0) {
    let selected = fileCandidates[0]!;
    const hint = options.recentHint?.trim().toLowerCase();

    if (hint && fileCandidates.length > 1) {
      const now = Date.now();
      const recentWindowMs = 15 * 60 * 1000;
      const topCandidates = fileCandidates
        .slice(0, 5)
        .filter((c) => now - c.mtimeMs <= recentWindowMs || c === fileCandidates[0]);

      for (const candidate of topCandidates) {
        const tail = readFileTail(candidate.transcriptPath).toLowerCase();
        if (tail.includes(hint)) {
          selected = candidate;
          break;
        }
      }
    }

    const entries =
      selected.source === 'claude-code'
        ? readClaudeTranscriptFile(selected.transcriptPath)
        : readCodexTranscriptFile(selected.transcriptPath);

    return {
      source: selected.source,
      sessionKey: `${selected.source}:${selected.sessionId}`,
      transcriptPath: selected.transcriptPath,
      entries,
    };
  }

  // Tier 2b: OpenCode SQLite fallback
  const openCodeDbPath = options.openCodeDbPath ?? getDefaultOpenCodeDbPath();
  const ocSessions = await listOpenCodeSessionsFromDb(openCodeDbPath, cwd);
  if (ocSessions.length > 0) {
    const latest = ocSessions[0]!;
    const entries = await readOpenCodeSessionFromDb(latest.id, openCodeDbPath);
    return {
      source: 'opencode-db',
      sessionKey: `opencode:${latest.id}`,
      transcriptPath: openCodeDbPath,
      entries,
    };
  }

  return null;
}
