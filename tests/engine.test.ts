import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { callLongContextModel } from '../src/core/client.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { AskContextEngine } from '../src/core/engine.js';
import type { HistoryEntry } from '../src/core/types.js';

interface CapturedBody {
  model: string;
  messages: Array<{ role: string; content: string }>;
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('AskContextEngine', () => {
  it('enforces strict role alternation, prefix stability, and DeepSeek cache telemetry', async () => {
    const captured: CapturedBody[] = [];
    let callIdx = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      callIdx++;
      captured.push(JSON.parse(String(init?.body)) as CapturedBody);
      return makeJsonResponse({
        choices: [{ message: { content: 'In [m0001], the user required PostgreSQL 16.' } }],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 40,
          prompt_cache_hit_tokens: callIdx === 1 ? 0 : 940,
          prompt_cache_miss_tokens: callIdx === 1 ? 1000 : 60,
        },
      });
    };

    const engine = new AskContextEngine();
    const baseEntries: HistoryEntry[] = [
      { id: '1', role: 'user', content: 'Please use PostgreSQL 16 and Drizzle ORM.' },
      { id: '2', role: 'assistant', content: 'Acknowledged.' },
    ];

    const r1 = await engine.ask({
      entries: baseEntries,
      params: { question: 'Which database did I ask for?' },
      sessionKey: 'sess-1',
      config: { apiKey: 'test-key' },
      fetchImpl: mockFetch,
    });

    assert.match(r1.answer, /PostgreSQL 16/);
    assert.match(r1.answer, /cache 0%/);
    assert.deepEqual(
      captured[0]!.messages.map((m) => m.role),
      ['system', 'user', 'assistant', 'user'],
    );

    const grownEntries: HistoryEntry[] = [
      ...baseEntries,
      { id: '3', role: 'user', content: 'Also set pool size to 25.' },
      { id: '4', role: 'assistant', content: 'Set pool size to 25.' },
    ];

    const r2 = await engine.ask({
      entries: grownEntries,
      params: { question: 'What pool size did I set?' },
      sessionKey: 'sess-1',
      config: { apiKey: 'test-key' },
      fetchImpl: mockFetch,
    });

    assert.equal(r2.telemetry.cacheHitTokens, 940);
    assert.equal(r2.telemetry.cacheHitRate, 0.94);
    assert.match(r2.answer, /cache 94%/);

    // Strip the closing tag to verify strict transcript prefix preservation across calls
    const prefix1 = captured[0]!.messages[1]!.content.replace('</conversation_transcript>', '');
    const prefix2 = captured[1]!.messages[1]!.content;
    assert.ok(prefix2.startsWith(prefix1), 'transcript prefix must stay byte-identical across turns');
  });

  it('recovers from upstream context overflow via sticky coarse floor and supports scope=early', async () => {
    const engine = new AskContextEngine();
    const entries: HistoryEntry[] = Array.from({ length: 30 }, (_, i) => ({
      id: `m-${i + 1}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Entry ${i + 1}: ` + 'alpha beta gamma '.repeat(40),
    }));

    let attempts = 0;
    const seenTranscripts: string[] = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      attempts++;
      const body = JSON.parse(String(init?.body)) as CapturedBody;
      seenTranscripts.push(body.messages[1]!.content);

      if (attempts === 1) {
        return makeJsonResponse(
          {
            error: {
              message:
                "This model's maximum context length is 100000 tokens. However, your messages resulted in 120000 tokens.",
            },
          },
          400,
        );
      }

      return makeJsonResponse({
        choices: [{ message: { content: 'Found after coarse floor adjustment.' } }],
        usage: { prompt_tokens: 40000, completion_tokens: 20, prompt_cache_hit_tokens: 38000 },
      });
    };

    const res = await engine.ask({
      entries,
      params: { question: 'Find latest constraint' },
      sessionKey: 'overflow-sess',
      config: { apiKey: 'test-key', overflowStepTokens: 1000 },
      fetchImpl: mockFetch,
    });

    assert.equal(attempts, 2);
    assert.equal(res.telemetry.overflowRetries, 1);
    assert.ok(res.telemetry.entriesSkippedByFloor > 0);
    const stickyFloor = engine.getSessionFloor('overflow-sess');
    assert.equal(stickyFloor, res.telemetry.entriesSkippedByFloor);

    // Querying with scope="early" inspects entries before the sticky floor
    const earlyRes = await engine.ask({
      entries,
      params: { question: 'What happened in Entry 1?', scope: 'early' },
      sessionKey: 'overflow-sess',
      config: { apiKey: 'test-key', overflowStepTokens: 1000 },
      fetchImpl: mockFetch,
    });

    assert.equal(earlyRes.telemetry.entriesSkippedByFloor, 0);
    assert.ok(seenTranscripts[2]!.includes('Entry 1:'));
    assert.ok(!seenTranscripts[2]!.includes('Entry 30:'));
  });

  it('spills oversized answers to a temp file pointer when allowed, and truncates cleanly when disabled', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-ctx-test-'));
    try {
      const hugeAnswer = 'VERBATIM_LINE\n'.repeat(800); // > 11,000 chars
      const mockFetch: typeof fetch = async () =>
        makeJsonResponse({
          choices: [{ message: { content: hugeAnswer } }],
          usage: { prompt_tokens: 500, completion_tokens: 3000 },
        });

      const engine = new AskContextEngine();
      const entries: HistoryEntry[] = [{ id: '1', role: 'user', content: 'Give verbatim config' }];

      const withPointer = await engine.ask({
        entries,
        params: { question: 'Return full config', need_verbatim: true },
        sessionKey: 'fp-sess',
        config: {
          apiKey: 'test-key',
          inlineLimitChars: 2000,
          allowFilePointer: true,
          tempDir: tmpRoot,
        },
        fetchImpl: mockFetch,
      });

      assert.ok(withPointer.filePointerPath);
      assert.ok(fs.existsSync(withPointer.filePointerPath!));
      assert.equal(fs.readFileSync(withPointer.filePointerPath!, 'utf8'), hugeAnswer.trim());
      assert.ok(withPointer.answer.includes(withPointer.filePointerPath!));
      assert.ok(withPointer.answer.length < hugeAnswer.length);

      const withoutPointer = await engine.ask({
        entries,
        params: { question: 'Return full config', need_verbatim: true },
        sessionKey: 'fp-sess-inline',
        config: {
          apiKey: 'test-key',
          inlineLimitChars: 2000,
          allowFilePointer: false,
          tempDir: tmpRoot,
        },
        fetchImpl: mockFetch,
      });

      assert.equal(withoutPointer.filePointerPath, undefined);
      assert.match(withoutPointer.answer, /file pointers are disabled/i);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('retries transient HTTP 429/503 responses before succeeding', async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
      }
      if (calls === 2) {
        return new Response('service unavailable', { status: 503 });
      }
      return makeJsonResponse({
        choices: [{ message: { content: 'Recovered on attempt 3.' } }],
        usage: { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 90 },
      });
    };

    const res = await callLongContextModel({
      config: { ...DEFAULT_CONFIG, apiKey: 'test-key' },
      transcriptBody: '[m0001 | USER]\nHello\n\n',
      queryMessage: 'Question: Hello?',
      fetchImpl: mockFetch,
      retryBaseDelayMs: 1,
    });

    assert.equal(calls, 3);
    assert.equal(res.text, 'Recovered on attempt 3.');
    assert.equal(res.cacheHitTokens, 90);
  });
});
