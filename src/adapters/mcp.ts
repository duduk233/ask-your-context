import type { Readable, Writable } from 'node:stream';
import { AskContextEngine } from '../core/engine.js';
import {
  buildToolJsonSchema,
  TOOL_DESCRIPTION,
  TOOL_NAME,
} from '../core/tool-spec.js';
import type { AskContextConfig, AskContextParams } from '../core/types.js';
import {
  resolveSessionTranscript,
  type ResolveTranscriptOptions,
} from '../transcripts/resolver.js';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;
const SERVER_INFO = {
  name: 'ask-your-context',
  version: '0.1.0',
};

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface McpServerOptions {
  input?: Readable;
  output?: Writable;
  stderr?: Writable;
  config?: Partial<AskContextConfig>;
  engine?: AskContextEngine;
  fetchImpl?: typeof fetch;
  resolveOptions?: ResolveTranscriptOptions;
}

/**
 * Zero-dependency, spec-compliant MCP stdio server (JSON-RPC 2.0 over NDJSON).
 * Never writes diagnostic logs to stdout; all logs go exclusively to stderr.
 */
export class AskContextMcpServer {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly stderr: Writable;
  private readonly engine: AskContextEngine;
  private readonly configOverrides?: Partial<AskContextConfig>;
  private readonly fetchImpl?: typeof fetch;
  private readonly resolveOptions?: ResolveTranscriptOptions;
  private readonly inflight = new Map<string | number, AbortController>();
  private buffer = '';

  constructor(options: McpServerOptions = {}) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
    this.engine = options.engine ?? new AskContextEngine();
    this.configOverrides = options.config;
    this.fetchImpl = options.fetchImpl;
    this.resolveOptions = options.resolveOptions;
  }

  start(): void {
    this.input.setEncoding('utf8');
    this.input.on('data', (chunk: string) => {
      this.buffer += chunk;
      this.drainLines();
    });
    this.input.on('end', () => {
      for (const controller of this.inflight.values()) {
        controller.abort(new Error('MCP stdin closed'));
      }
      this.inflight.clear();
    });
  }

  private logStderr(msg: string): void {
    this.stderr.write(`[ask-your-context-mcp] ${msg}\n`);
  }

  private writeResponse(resp: JsonRpcResponse): void {
    this.output.write(`${JSON.stringify(resp)}\n`);
  }

  private drainLines(): void {
    let newlineIdx: number;
    while ((newlineIdx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (!line) continue;
      void this.handleLine(line);
    }
  }

  private async handleLine(line: string): Promise<void> {
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(line) as JsonRpcRequest;
    } catch {
      this.writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' },
      });
      return;
    }

    if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
      if (req && req.id !== undefined) {
        this.writeResponse({
          jsonrpc: '2.0',
          id: req.id ?? null,
          error: { code: -32600, message: 'Invalid Request' },
        });
      }
      return;
    }

    const isNotification = req.id === undefined;

    // Handle cancellation notifications
    if (req.method === 'notifications/cancelled') {
      const targetId = req.params?.['requestId'] as string | number | undefined;
      if (targetId !== undefined) {
        const controller = this.inflight.get(targetId);
        if (controller) {
          controller.abort(new Error('Cancelled by MCP client'));
          this.inflight.delete(targetId);
        }
      }
      return;
    }

    if (req.method === 'notifications/initialized' || isNotification) {
      return;
    }

    const id = req.id!;
    try {
      const result = await this.dispatch(req, id);
      this.writeResponse({ jsonrpc: '2.0', id, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code =
        err instanceof McpProtocolError ? err.code : -32603;
      this.writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code, message },
      });
    }
  }

  private async dispatch(req: JsonRpcRequest, id: string | number | null): Promise<unknown> {
    switch (req.method) {
      case 'initialize': {
        const requested =
          typeof req.params?.['protocolVersion'] === 'string'
            ? req.params['protocolVersion']
            : '';
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(
          requested as (typeof SUPPORTED_PROTOCOL_VERSIONS)[number],
        )
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];

        return {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        };
      }

      case 'ping':
        return {};

      case 'resources/list':
        return { resources: [] };

      case 'prompts/list':
        return { prompts: [] };

      case 'tools/list':
        return {
          tools: [
            {
              name: TOOL_NAME,
              description: TOOL_DESCRIPTION,
              inputSchema: buildToolJsonSchema({ includeRecentHint: true }),
            },
          ],
        };

      case 'tools/call':
        return this.handleToolCall(req.params ?? {}, id);

      default:
        throw new McpProtocolError(-32601, `Method not found: ${req.method}`);
    }
  }

  private async handleToolCall(
    params: Record<string, unknown>,
    id: string | number | null,
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    const toolName = typeof params['name'] === 'string' ? params['name'] : '';
    if (toolName !== TOOL_NAME) {
      throw new McpProtocolError(-32602, `Unknown tool: ${toolName}`);
    }

    const args = (params['arguments'] ?? {}) as Partial<AskContextParams>;
    const question = typeof args.question === 'string' ? args.question.trim() : '';
    if (!question) {
      return {
        content: [{ type: 'text', text: 'ask_context error: "question" must be a non-empty string.' }],
        isError: true,
      };
    }

    const controller = new AbortController();
    if (id !== null) {
      this.inflight.set(id, controller);
    }

    try {
      const resolved = await resolveSessionTranscript({
        ...this.resolveOptions,
        recentHint: args.recent_hint,
      });

      if (!resolved) {
        return {
          content: [
            {
              type: 'text',
              text:
                'NOT_FOUND: Could not locate an active conversation transcript for the current workspace. ' +
                'Supported auto-discovery: Claude Code, Codex CLI, OpenCode, or set ASK_CONTEXT_TRANSCRIPT_PATH.',
            },
          ],
          isError: true,
        };
      }

      const result = await this.engine.ask({
        entries: resolved.entries,
        params: {
          question,
          focus: typeof args.focus === 'string' ? args.focus : undefined,
          need_verbatim: typeof args.need_verbatim === 'boolean' ? args.need_verbatim : undefined,
          recent_hint: typeof args.recent_hint === 'string' ? args.recent_hint : undefined,
          scope: args.scope === 'early' ? 'early' : 'default',
        },
        sessionKey: resolved.sessionKey,
        config: this.configOverrides,
        signal: controller.signal,
        fetchImpl: this.fetchImpl,
        onLog: (_level, message) => this.logStderr(message),
      });

      return {
        content: [{ type: 'text', text: result.answer }],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text', text: `ask_context error: ${message}` }],
        isError: true,
      };
    } finally {
      if (id !== null) {
        this.inflight.delete(id);
      }
    }
  }
}

class McpProtocolError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export function startMcpServer(options: McpServerOptions = {}): AskContextMcpServer {
  const server = new AskContextMcpServer(options);
  server.start();
  return server;
}
