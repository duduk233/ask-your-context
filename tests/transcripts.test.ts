import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { encodeClaudeProjectDir, parseClaudeJsonl } from '../src/transcripts/claude.js';
import { parseCodexJsonl } from '../src/transcripts/codex.js';
import {
  listOpenCodeSessionsFromDb,
  readOpenCodeSessionFromDb,
} from '../src/transcripts/opencode-db.js';
import { resolveSessionTranscript } from '../src/transcripts/resolver.js';

describe('transcript parsers & 3-tier session resolver', () => {
  it('parses Claude Code JSONL preserving pre-compaction turns and tool names while skipping compact summaries', () => {
    const raw = [
      JSON.stringify({
        uuid: 'u1',
        type: 'user',
        cwd: '/tmp/my-app',
        message: { role: 'user', content: 'Rule #1: never modify migrations/001.sql.' },
      }),
      JSON.stringify({
        uuid: 'a1',
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking files.' },
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'schema.sql' } },
          ],
        },
      }),
      JSON.stringify({
        uuid: 'u2',
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'CREATE TABLE users (id INT);' }],
        },
      }),
      JSON.stringify({
        uuid: 'c1',
        type: 'user',
        isCompactSummary: true,
        message: { role: 'user', content: 'Summary of earlier conversation...' },
      }),
      // Legacy Claude compaction continuation boilerplate without isCompactSummary flag
      JSON.stringify({
        uuid: 'c2',
        type: 'user',
        message: {
          role: 'user',
          content:
            'This session is being continued from a previous conversation that ran out of context. The conversation is summarized below:\nWe edited migrations.',
        },
      }),
      JSON.stringify({
        uuid: 's1',
        type: 'user',
        isSidechain: true,
        message: { role: 'user', content: 'Subagent internal prompt' },
      }),
    ].join('\n');

    const entries = parseClaudeJsonl(raw);
    assert.equal(entries.length, 3);
    assert.equal(entries[0]?.role, 'user');
    assert.match(entries[0]!.content, /migrations\/001\.sql/);
    assert.equal(entries[2]?.role, 'tool');
    assert.equal(entries[2]?.toolName, 'Read');
    assert.ok(entries.every((e) => !e.content.includes('Summary of earlier')));
    assert.ok(entries.every((e) => !e.content.includes('This session is being continued')));
    assert.ok(entries.every((e) => !e.content.includes('Subagent internal')));
  });

  it('parses Codex CLI rollout JSONL without duplicating mirrored event_msg rows and skips compaction', () => {
    const raw = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'codex-123', cwd: '/tmp/my-app' },
      }),
      // Modern Codex writes both event_msg and response_item for the same turn
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Use Redis DB index 7.' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Use Redis DB index 7.' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'function_call', call_id: 'fc_1', name: 'shell', arguments: '{}' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'fc_1', output: 'PONG' },
      }),
      JSON.stringify({ type: 'compacted', payload: { message: 'Compacted away' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'Configured Redis.' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Configured Redis.' }],
        },
      }),
    ].join('\n');

    const entries = parseCodexJsonl(raw);
    assert.equal(entries.length, 3, 'mirrored event_msg rows must not duplicate response_item turns');
    assert.equal(entries[0]?.content, 'Use Redis DB index 7.');
    assert.equal(entries[1]?.role, 'tool');
    assert.equal(entries[1]?.toolName, 'shell');
    assert.equal(entries[1]?.content, 'PONG');
    assert.equal(entries[2]?.role, 'assistant');
    assert.equal(entries[2]?.content, 'Configured Redis.');

    // Legacy event_msg-only rollout still falls back cleanly
    const legacyRaw = [
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Legacy prompt' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'Legacy reply' } }),
    ].join('\n');
    const legacyEntries = parseCodexJsonl(legacyRaw);
    assert.equal(legacyEntries.length, 2);
    assert.equal(legacyEntries[0]?.content, 'Legacy prompt');
    assert.equal(legacyEntries[1]?.content, 'Legacy reply');
  });

  it('reads full OpenCode session messages from SQLite opencode.db', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-ctx-ocdb-'));
    try {
      const dbPath = path.join(tmpDir, 'opencode.db');
      const setupSql = `
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
        INSERT INTO session VALUES ('ses_1', '/tmp/proj-a', 'Build API', 2000);
        INSERT INTO message VALUES ('msg_1', 'ses_1', 1000, '{"role":"user"}');
        INSERT INTO part VALUES ('p_1', 'msg_1', 'ses_1', 1000, '{"type":"text","text":"Use snake_case JSON keys."}');
        INSERT INTO message VALUES ('msg_2', 'ses_1', 1500, '{"role":"assistant","mode":"compaction"}');
        INSERT INTO part VALUES ('p_2', 'msg_2', 'ses_1', 1500, '{"type":"compaction"}');
        INSERT INTO part VALUES ('p_3', 'msg_2', 'ses_1', 1501, '{"type":"text","text":"Old summary text"}');
        INSERT INTO message VALUES ('msg_3', 'ses_1', 1800, '{"role":"assistant"}');
        INSERT INTO part VALUES ('p_3r', 'msg_3', 'ses_1', 1799, '{"type":"reasoning","text":"Internal chain of thought"}');
        INSERT INTO part VALUES ('p_4', 'msg_3', 'ses_1', 1800, '{"type":"text","text":"Sure, using snake_case."}');
      `;

      let created = false;
      try {
        const sqliteModName = 'node:sqlite';
        const sqlite = (await import(sqliteModName)) as {
          DatabaseSync: new (p: string) => {
            exec: (sql: string) => void;
            close: () => void;
          };
        };
        const db = new sqlite.DatabaseSync(dbPath);
        db.exec(setupSql);
        db.close();
        created = true;
      } catch {
        // Fallback to sqlite3 CLI on Node 20
        try {
          execFileSync('sqlite3', [dbPath], { input: setupSql, stdio: ['pipe', 'ignore', 'ignore'] });
          created = true;
        } catch {
          t.skip('Neither node:sqlite nor sqlite3 CLI is available in this runtime');
          return;
        }
      }
      if (!created) return;

      const sessions = await listOpenCodeSessionsFromDb(dbPath, '/tmp/proj-a');
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]?.id, 'ses_1');

      const entries = await readOpenCodeSessionFromDb('ses_1', dbPath);
      assert.equal(entries.length, 3);
      assert.equal(entries[0]?.content, 'Use snake_case JSON keys.');
      assert.equal(entries[1]?.isCompaction, true);
      assert.equal(entries[2]?.content, 'Sure, using snake_case.');
      assert.ok(entries.every((e) => !e.content.includes('Internal chain of thought')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves sessions via hook pointer and disambiguates multi-window sessions using recentHint', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-ctx-resolve-'));
    try {
      const workspace = path.join(tmpDir, 'my-repo');
      fs.mkdirSync(workspace, { recursive: true });
      const claudeProjects = path.join(tmpDir, 'claude-projects');
      const encodedDir = path.join(claudeProjects, encodeClaudeProjectDir(workspace));
      fs.mkdirSync(encodedDir, { recursive: true });

      const sessA = path.join(encodedDir, 'session-a.jsonl');
      const sessB = path.join(encodedDir, 'session-b.jsonl');

      fs.writeFileSync(
        sessA,
        JSON.stringify({
          uuid: 'a1',
          type: 'user',
          cwd: workspace,
          message: { role: 'user', content: 'Window A discussing billing webhook secret ALPHA_99' },
        }) + '\n',
      );
      fs.writeFileSync(
        sessB,
        JSON.stringify({
          uuid: 'b1',
          type: 'user',
          cwd: workspace,
          message: { role: 'user', content: 'Window B discussing dark mode CSS tokens' },
        }) + '\n',
      );

      // Make sessB slightly newer so default picks sessB, while recentHint="billing webhook" selects sessA
      const now = Date.now() / 1000;
      fs.utimesSync(sessA, now - 10, now - 10);
      fs.utimesSync(sessB, now, now);

      const defaultPick = await resolveSessionTranscript({
        cwd: workspace,
        claudeProjectsDir: claudeProjects,
        codexSessionsDir: path.join(tmpDir, 'empty-codex'),
        openCodeDbPath: path.join(tmpDir, 'missing.db'),
        pointerFilePath: path.join(tmpDir, 'missing-pointer.json'),
        env: {},
      });
      assert.equal(defaultPick?.transcriptPath, sessB);

      const disambiguated = await resolveSessionTranscript({
        cwd: workspace,
        recentHint: 'billing webhook',
        claudeProjectsDir: claudeProjects,
        codexSessionsDir: path.join(tmpDir, 'empty-codex'),
        openCodeDbPath: path.join(tmpDir, 'missing.db'),
        pointerFilePath: path.join(tmpDir, 'missing-pointer.json'),
        env: {},
      });
      assert.equal(disambiguated?.transcriptPath, sessA);

      // Hook pointer takes priority (Tier 1b) even from a nested subdirectory
      const pointerFile = path.join(tmpDir, 'pointer.json');
      fs.writeFileSync(
        pointerFile,
        JSON.stringify({
          [path.resolve(workspace)]: {
            client: 'claude-code',
            sessionId: 'session-a',
            transcriptPath: sessA,
            cwd: path.resolve(workspace),
            updatedAt: Date.now(),
          },
        }),
      );
      const subDir = path.join(workspace, 'packages', 'api');
      fs.mkdirSync(subDir, { recursive: true });

      const fromPointer = await resolveSessionTranscript({
        cwd: subDir,
        pointerFilePath: pointerFile,
        claudeProjectsDir: claudeProjects,
        codexSessionsDir: path.join(tmpDir, 'empty-codex'),
        openCodeDbPath: path.join(tmpDir, 'missing.db'),
        env: {},
      });
      assert.equal(fromPointer?.source, 'hook-pointer');
      assert.equal(fromPointer?.transcriptPath, sessA);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
