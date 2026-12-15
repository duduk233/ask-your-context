import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { apply as applyDsh, type DshContext } from '../src/adapters/dsh.js';
import { AskContextPlugin, createOpenCodePlugin } from '../src/adapters/opencode.js';
import {
  createPiExtension,
  type PiExtensionContext,
  type PiToolDefinition,
} from '../src/adapters/pi.js';
import { runInit } from '../src/cli/init.js';
import * as rootEntry from '../src/index.js';

function createMockFetch(expectedNeedle: string, answerText: string): typeof fetch {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    const transcript = body.messages[1]?.content ?? '';
    assert.ok(
      transcript.includes(expectedNeedle),
      `expected transcript to include "${expectedNeedle}", got:\n${transcript}`,
    );
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: answerText } }],
        usage: { prompt_tokens: 200, completion_tokens: 20, prompt_cache_hit_tokens: 180 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
}

describe('host adapters (Pi, OpenCode, DeepSeek Harness)', () => {
  it('Pi extension registers ask_context tool and reads pre-compaction branch entries', async () => {
    let registeredTool: PiToolDefinition | undefined;
    let registeredCommand:
      | ((args: string, ctx: PiExtensionContext) => Promise<void> | void)
      | undefined;

    const ext = createPiExtension({
      config: { apiKey: 'test-key' },
      fetchImpl: createMockFetch('TOKEN_PI_42', 'Found TOKEN_PI_42 in [m0001].'),
    });

    ext({
      registerTool(t) {
        registeredTool = t;
      },
      registerCommand(name, def) {
        if (name === 'ask-context') registeredCommand = def.handler;
      },
    });

    assert.ok(registeredTool);
    assert.equal(registeredTool.name, 'ask_context');
    assert.ok(registeredCommand);

    const mockCtx = {
      sessionManager: {
        getSessionId: () => 'pi-branch-1',
        getBranch: () => [
          {
            id: 'e1',
            type: 'message',
            message: { role: 'user', content: [{ type: 'text', text: 'Secret token: TOKEN_PI_42' }] },
          },
          { id: 'e2', type: 'compaction' },
          {
            id: 'e3',
            type: 'message',
            message: { role: 'assistant', content: [{ type: 'text', text: 'Continuing...' }] },
          },
        ],
      },
    };

    const res = await registeredTool.execute(
      'tc-1',
      { question: 'What was the secret token?' },
      undefined,
      undefined,
      mockCtx,
    );

    assert.ok(!res.isError);
    assert.match(res.content[0]!.text, /TOKEN_PI_42/);

    // Also verify /ask-context slash command
    const notifications: string[] = [];
    await registeredCommand('What was the secret token?', {
      ...mockCtx,
      ui: {
        notify(msg) {
          notifications.push(msg);
        },
      },
    });
    assert.equal(notifications.length, 1);
    assert.match(notifications[0]!, /TOKEN_PI_42/);
  });

  it('OpenCode plugin registers ask_context and reads full messages via SDK client', async () => {
    const pluginFactory = createOpenCodePlugin({
      config: { apiKey: 'test-key' },
      fetchImpl: createMockFetch('OPENCODE_RULE_9', 'In [m0001]: OPENCODE_RULE_9.'),
    });

    const hooks = await pluginFactory({
      client: {
        session: {
          async messages() {
            return {
              data: [
                {
                  info: { id: 'm1', role: 'user' },
                  parts: [{ type: 'text', text: 'Remember OPENCODE_RULE_9 for retries.' }],
                },
                {
                  info: { id: 'm2', role: 'assistant', summary: true },
                  parts: [{ type: 'compaction' }, { type: 'text', text: 'Old summary' }],
                },
              ],
            };
          },
        },
      },
    });

    const askTool = hooks.tool.ask_context as {
      execute: (args: { question: string }, ctx: { sessionID: string }) => Promise<string>;
    };
    assert.ok(askTool);

    const output = await askTool.execute(
      { question: 'What retry rule did I specify?' },
      { sessionID: 'ses_oc_1' },
    );
    assert.match(output, /OPENCODE_RULE_9/);
  });

  it('DeepSeek Harness v0.3.0 Cordis plugin registers ToolDefinition and reads exec.agent.session.readEvents()', async () => {
    let registered: Record<string, unknown> | undefined;

    const mockCtx: DshContext = new Proxy(
      {
        tools: {
          register(toolSpec: unknown) {
            registered = toolSpec as Record<string, unknown>;
          },
        },
        get(_serviceName: string) {
          return undefined;
        },
      },
      {
        get(target, prop, receiver) {
          if (prop === 'sessionQuery' || prop === 'sessionLog') {
            throw new Error(`cannot get property "${String(prop)}" without inject`);
          }
          return Reflect.get(target, prop, receiver);
        },
      },
    );

    applyDsh(mockCtx, {
      apiKey: 'test-key',
      fetchImpl: createMockFetch('DSH_FLAG_7', 'In [m0001], region is ap-southeast-1 (DSH_FLAG_7).'),
    });

    assert.ok(registered);
    assert.equal(registered['name'], 'ask_context');
    assert.equal(registered['host'], 'independent');
    assert.equal(typeof registered['isConcurrencySafe'], 'function');
    assert.equal((registered['isConcurrencySafe'] as () => boolean)(), true);
    assert.equal(
      (registered['parameters'] as Record<string, unknown>)['type'],
      'object',
    );

    const execute = registered['execute'] as (
      args: { question: string },
      exec: {
        agent: {
          session: {
            id: string;
            readEvents: (fromSeq?: number) => Promise<readonly unknown[]>;
          };
        };
      },
    ) => Promise<string>;

    const answer = await execute(
      { question: 'What deploy region did I choose?' },
      {
        agent: {
          session: {
            id: 'dsh-v03-sess-99',
            async readEvents() {
              return [
                {
                  type: 'user/message',
                  seq: 1,
                  time: 1000,
                  surfaceOp: 'append',
                  data: {
                    id: 'u1',
                    role: 'user',
                    content: [{ type: 'text', text: 'Deploy target is ap-southeast-1 (DSH_FLAG_7).' }],
                  },
                },
                {
                  type: 'tool/call',
                  seq: 2,
                  time: 1001,
                  data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"cmd":"pwd"}' },
                },
                {
                  type: 'tool/result',
                  seq: 3,
                  time: 1002,
                  surfaceOp: 'append',
                  data: {
                    turn: 1,
                    step: 1,
                    message: {
                      id: 'tr1',
                      role: 'tool',
                      toolCallId: 'c1',
                      source: { kind: 'tool', callId: 'c1' },
                      content: [{ type: 'text', text: '/workspace' }],
                    },
                  },
                },
                // Compaction surface replacement MUST be skipped
                {
                  type: 'user/message',
                  seq: 4,
                  time: 1003,
                  surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
                  data: {
                    id: 'cmp1',
                    role: 'user',
                    content: [{ type: 'text', text: 'Compacted summary that forgot DSH_FLAG_7' }],
                  },
                },
              ];
            },
          },
        },
      },
    );
    assert.match(answer, /DSH_FLAG_7/);
  });

  it('root package entry exports only AskContextPlugin so OpenCode native loader invokes it once', () => {
    const exportedFunctions = [...new Set(Object.values(rootEntry).filter((v) => typeof v === 'function'))];
    assert.equal(exportedFunctions.length, 1);
    assert.equal(exportedFunctions[0], AskContextPlugin);
    assert.equal(rootEntry.default, AskContextPlugin);
  });

  it('ask-ctx init writes config with 0600 permissions and preserves existing fields on update', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-ctx-init-'));
    try {
      const cfgPath = path.join(tmpDir, 'config.json');
      const r1 = await runInit({
        apiKey: 'sk-first-key',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        configPath: cfgPath,
        interactive: false,
      });
      assert.equal(r1.configPath, cfgPath);
      const stat = fs.statSync(cfgPath);
      if (process.platform !== 'win32') {
        assert.equal(stat.mode & 0o777, 0o600);
      }

      const r2 = await runInit({
        model: 'deepseek-reasoner',
        allowFilePointer: false,
        configPath: cfgPath,
        interactive: false,
      });
      assert.equal(r2.written.apiKey, 'sk-first-key');
      assert.equal(r2.written.model, 'deepseek-reasoner');
      assert.equal(r2.written.allowFilePointer, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
