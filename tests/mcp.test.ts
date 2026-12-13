import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { AskContextMcpServer } from '../src/adapters/mcp.js';

function createRpcHarness(serverOutput: PassThrough) {
  let buf = '';
  const queue: Array<Record<string, unknown>> = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];

  serverOutput.setEncoding('utf8');
  serverOutput.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    }
  });

  return {
    nextMessage(): Promise<Record<string, unknown>> {
      const existing = queue.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

describe('AskContextMcpServer (stdio JSON-RPC 2.0)', () => {
  it('completes initialize -> tools/list -> tools/call end-to-end with zero stdout pollution', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-ctx-mcp-'));
    try {
      const transcriptFile = path.join(tmpDir, 'session.jsonl');
      fs.writeFileSync(
        transcriptFile,
        [
          JSON.stringify({
            uuid: 'u1',
            type: 'user',
            message: { role: 'user', content: 'The production feature flag is FF_QUANTUM_2026.' },
          }),
          JSON.stringify({
            uuid: 'a1',
            type: 'assistant',
            message: { role: 'assistant', content: 'Noted FF_QUANTUM_2026.' },
          }),
        ].join('\n') + '\n',
      );

      const input = new PassThrough();
      const output = new PassThrough();
      const stderr = new PassThrough();

      const server = new AskContextMcpServer({
        input,
        output,
        stderr,
        config: { apiKey: 'test-key' },
        resolveOptions: { explicitPath: transcriptFile },
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as {
            messages: Array<{ content: string }>;
          };
          assert.ok(body.messages[1]!.content.includes('FF_QUANTUM_2026'));
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'In [m0001], feature flag is FF_QUANTUM_2026.' } }],
              usage: { prompt_tokens: 150, completion_tokens: 15, prompt_cache_hit_tokens: 120 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      server.start();

      const rpc = createRpcHarness(output);

      // 1. initialize
      input.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }) + '\n',
      );
      const initResp = await rpc.nextMessage();
      assert.equal(initResp['id'], 1);
      const initResult = initResp['result'] as Record<string, unknown>;
      assert.equal(initResult['protocolVersion'], '2025-03-26');

      // 2. notifications/initialized (no response expected)
      input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      // 3. tools/list
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
      const listResp = await rpc.nextMessage();
      assert.equal(listResp['id'], 2);
      const tools = ((listResp['result'] as Record<string, unknown>)['tools'] as Array<Record<string, unknown>>);
      assert.equal(tools.length, 1);
      assert.equal(tools[0]?.['name'], 'ask_context');

      // 4. tools/call
      input.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'ask_context',
            arguments: { question: 'What is the production feature flag?' },
          },
        }) + '\n',
      );
      const callResp = await rpc.nextMessage();
      assert.equal(callResp['id'], 3);
      const callResult = callResp['result'] as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      assert.ok(!callResult.isError);
      assert.match(callResult.content[0]!.text, /FF_QUANTUM_2026/);
      assert.match(callResult.content[0]!.text, /cache 80%/);

      input.end();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
