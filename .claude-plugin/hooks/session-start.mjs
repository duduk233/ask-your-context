#!/usr/bin/env node
/**
 * Claude Code SessionStart hook.
 * Reads JSON payload from stdin ({ session_id, transcript_path, cwd, ... })
 * and records the active transcript pointer in an atomic per-user pointer file
 * so ask-ctx-mcp resolves the exact active session with zero guessing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const POINTER_FILE = path.join(os.tmpdir(), 'ask-your-context-sessions.json');
const MAX_ENTRIES = 64;

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function loadPointers() {
  try {
    const raw = fs.readFileSync(POINTER_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Ignore missing or corrupt pointer file
  }
  return {};
}

async function main() {
  const raw = await readStdin();
  if (!raw) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }

  const transcriptPath = typeof payload.transcript_path === 'string' ? payload.transcript_path : '';
  const cwd = typeof payload.cwd === 'string' ? path.resolve(payload.cwd) : process.cwd();
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : '';

  if (!transcriptPath) return;

  const pointers = loadPointers();
  pointers[cwd] = {
    client: 'claude-code',
    sessionId,
    transcriptPath,
    cwd,
    updatedAt: Date.now(),
  };

  // Prune stale entries beyond MAX_ENTRIES
  const entries = Object.entries(pointers).sort(
    (a, b) => ((b[1] && b[1].updatedAt) || 0) - ((a[1] && a[1].updatedAt) || 0),
  );
  const trimmed = Object.fromEntries(entries.slice(0, MAX_ENTRIES));

  const tmpPath = `${POINTER_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(trimmed, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, POINTER_FILE);
}

main().catch(() => {
  // Hooks must never break host session startup
  process.exit(0);
});
