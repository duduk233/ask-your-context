import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AttachmentRef, HistoryEntry, HistoryRole } from '../core/types.js';

export interface OpenCodeDbSessionSummary {
  id: string;
  directory?: string;
  title?: string;
  updatedAt: number;
}

export function getDefaultOpenCodeDbPath(): string {
  const xdgData = process.env['XDG_DATA_HOME'];
  if (xdgData && xdgData.trim()) {
    return path.join(xdgData, 'opencode', 'opencode.db');
  }
  if (process.platform === 'win32' && process.env['LOCALAPPDATA']) {
    return path.join(process.env['LOCALAPPDATA'], 'opencode', 'opencode.db');
  }
  return path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
}

interface SqliteRow {
  [key: string]: unknown;
}

async function querySqliteReadOnly(
  dbPath: string,
  sql: string,
  params: Array<string | number> = [],
): Promise<SqliteRow[]> {
  if (!fs.existsSync(dbPath)) return [];

  // Prefer Node's built-in node:sqlite (Node >= 22.5) with zero native addons.
  try {
    const modName = 'node:sqlite';
    const sqlite = (await import(modName)) as {
      DatabaseSync: new (
        location: string,
        opts?: { readOnly?: boolean },
      ) => {
        prepare: (q: string) => { all: (...args: unknown[]) => SqliteRow[] };
        close: () => void;
      };
    };
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare(sql).all(...params);
    } finally {
      db.close();
    }
  } catch {
    // Fall back to system sqlite3 CLI for Node 20 environments.
  }

  try {
    // Interpolate strictly escaped SQL literals for sqlite3 CLI fallback.
    let idx = 0;
    const interpolated = sql.replace(/\?/g, () => {
      const val = params[idx++];
      if (typeof val === 'number') return String(val);
      return `'${String(val ?? '').replace(/'/g, "''")}'`;
    });
    const out = execFileSync('sqlite3', ['-readonly', '-json', dbPath, interpolated], {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const trimmed = out.trim();
    if (!trimmed) return [];
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? (parsed as SqliteRow[]) : [];
  } catch {
    return [];
  }
}

function safeJsonParse(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed json
  }
  return null;
}

/**
 * Normalizes OpenCode message + part records (from either SDK client or SQLite)
 * into HistoryEntry[].
 */
export function normalizeOpenCodeMessages(
  messages: ReadonlyArray<{
    id?: string;
    info?: Record<string, unknown>;
    data?: Record<string, unknown>;
    role?: string;
    parts?: ReadonlyArray<Record<string, unknown>>;
  }>,
): HistoryEntry[] {
  const entries: HistoryEntry[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;

    const meta = msg.info ?? msg.data ?? {};
    const msgId = String(msg.id ?? meta['id'] ?? `oc-${i + 1}`);
    const rawRole = String(msg.role ?? meta['role'] ?? 'assistant').toLowerCase();
    const isSummary = Boolean(
      meta['summary'] ||
        meta['isCompaction'] ||
        meta['compaction'] ||
        String(meta['mode'] ?? '').toLowerCase() === 'compaction' ||
        String(meta['agent'] ?? '').toLowerCase() === 'compaction',
    );

    const parts = Array.isArray(msg.parts) ? msg.parts : [];
    const textChunks: string[] = [];
    const attachments: AttachmentRef[] = [];
    let hasCompactionPart = isSummary;

    for (let pIdx = 0; pIdx < parts.length; pIdx++) {
      const part = parts[pIdx];
      if (!part) continue;
      const payload = safeJsonParse(part['data']) ?? part;
      const type = String(part['type'] ?? payload['type'] ?? '').toLowerCase();

      if (type === 'compaction') {
        hasCompactionPart = true;
        continue;
      }

      // Skip model chain-of-thought reasoning blocks to avoid noise/bloat (consistent with DSH)
      if (type === 'reasoning') {
        continue;
      }

      if (type === 'text') {
        const text = typeof payload['text'] === 'string' ? payload['text'] : '';
        if (text.trim()) {
          textChunks.push(text);
        }
        continue;
      }

      if (type === 'file' || type === 'image') {
        attachments.push({
          kind: type,
          mimeType: typeof payload['mime'] === 'string' ? payload['mime'] : undefined,
          name: typeof payload['filename'] === 'string' ? payload['filename'] : undefined,
          data: typeof payload['url'] === 'string' ? payload['url'] : undefined,
        });
        continue;
      }

      if (
        !hasCompactionPart &&
        (type === 'tool' || type === 'tool-invocation' || type === 'tool_result')
      ) {
        const toolName = String(payload['tool'] ?? payload['toolName'] ?? payload['name'] ?? 'tool');
        const state = safeJsonParse(payload['state']) ?? payload;
        const output =
          typeof state['output'] === 'string'
            ? state['output']
            : typeof state['result'] === 'string'
              ? state['result']
              : state['output'] !== undefined
                ? JSON.stringify(state['output'])
                : '';

        if (output.trim()) {
          entries.push({
            id: `${msgId}:part:${pIdx}`,
            role: 'tool',
            toolName,
            content: output,
          });
        }
      }
    }

    if (textChunks.length > 0 || attachments.length > 0) {
      const role: HistoryRole =
        rawRole === 'user' ? 'user' : rawRole === 'tool' ? 'tool' : 'assistant';
      entries.push({
        id: msgId,
        role,
        content: textChunks.join('\n'),
        attachments: attachments.length > 0 ? attachments : undefined,
        isCompaction: hasCompactionPart,
      });
    }
  }

  return entries;
}

async function detectTables(dbPath: string): Promise<Set<string>> {
  const rows = await querySqliteReadOnly(
    dbPath,
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  );
  return new Set(rows.map((r) => String(r['name'] ?? '')));
}

export async function listOpenCodeSessionsFromDb(
  dbPath: string = getDefaultOpenCodeDbPath(),
  cwd?: string,
): Promise<OpenCodeDbSessionSummary[]> {
  if (!fs.existsSync(dbPath)) return [];
  const tables = await detectTables(dbPath);
  const sessionTable = tables.has('session')
    ? 'session'
    : tables.has('session_v2')
      ? 'session_v2'
      : null;
  if (!sessionTable) return [];

  const rows = await querySqliteReadOnly(
    dbPath,
    `SELECT * FROM ${sessionTable} ORDER BY rowid DESC LIMIT 30`,
  );

  const normalizedTarget = cwd ? path.resolve(cwd) : undefined;
  const results: OpenCodeDbSessionSummary[] = [];

  for (const row of rows) {
    const id = String(row['id'] ?? '');
    if (!id) continue;
    const dir =
      typeof row['directory'] === 'string'
        ? row['directory']
        : typeof row['cwd'] === 'string'
          ? row['cwd']
          : undefined;
    if (normalizedTarget && dir && path.resolve(dir) !== normalizedTarget) {
      continue;
    }
    const updatedRaw = row['time_updated'] ?? row['updated_at'] ?? row['time_created'] ?? 0;
    const updatedAt = typeof updatedRaw === 'number' ? updatedRaw : Number(updatedRaw) || 0;
    results.push({
      id,
      directory: dir,
      title: typeof row['title'] === 'string' ? row['title'] : undefined,
      updatedAt,
    });
  }

  return results.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function readOpenCodeSessionFromDb(
  sessionId: string,
  dbPath: string = getDefaultOpenCodeDbPath(),
): Promise<HistoryEntry[]> {
  if (!fs.existsSync(dbPath) || !sessionId) return [];
  const tables = await detectTables(dbPath);
  const msgTable = tables.has('message')
    ? 'message'
    : tables.has('session_message')
      ? 'session_message'
      : null;
  if (!msgTable) return [];

  const msgRows = await querySqliteReadOnly(
    dbPath,
    `SELECT * FROM ${msgTable} WHERE session_id = ? ORDER BY time_created ASC, rowid ASC`,
    [sessionId],
  );
  if (msgRows.length === 0) return [];

  const partsByMessage = new Map<string, Record<string, unknown>[]>();
  if (tables.has('part')) {
    const partRows = await querySqliteReadOnly(
      dbPath,
      `SELECT * FROM part WHERE session_id = ? ORDER BY time_created ASC, rowid ASC`,
      [sessionId],
    );
    for (const row of partRows) {
      const mid = String(row['message_id'] ?? '');
      if (!mid) continue;
      const list = partsByMessage.get(mid) ?? [];
      list.push(row);
      partsByMessage.set(mid, list);
    }
  }

  return normalizeOpenCodeMessages(
    msgRows.map((row) => {
      const id = String(row['id'] ?? '');
      const data = safeJsonParse(row['data']) ?? row;
      return {
        id,
        data,
        parts: partsByMessage.get(id) ?? [],
      };
    }),
  );
}
