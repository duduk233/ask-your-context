import { AskContextEngine } from '../core/engine.js';
import {
  buildToolJsonSchema,
  TOOL_DESCRIPTION,
  TOOL_LABEL,
  TOOL_NAME,
} from '../core/tool-spec.js';
import type {
  AskContextConfig,
  AskContextParams,
  AttachmentRef,
  HistoryEntry,
  HistoryRole,
} from '../core/types.js';

export interface PiContentPart {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  arguments?: unknown;
  mimeType?: string;
  data?: string;
}

export interface PiMessage {
  role?: string;
  content?: string | PiContentPart[];
  toolName?: string;
  toolCallId?: string;
  timestamp?: number | string;
}

export interface PiSessionEntry {
  id?: string;
  type?: string;
  message?: PiMessage;
  timestamp?: number | string;
}

export interface PiSessionManager {
  getBranch?: () => PiSessionEntry[];
  getEntries?: () => PiSessionEntry[];
  getSessionId?: () => string;
  getSessionFile?: () => string | undefined;
}

export interface PiExtensionContext {
  sessionManager?: PiSessionManager;
  ui?: {
    notify?: (message: string, level?: 'info' | 'warning' | 'error') => void;
  };
}

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: ReturnType<typeof buildToolJsonSchema>;
  execute: (
    toolCallId: string,
    params: AskContextParams,
    signalOrCtx?: AbortSignal | PiExtensionContext,
    onUpdate?: (partial: unknown) => void,
    ctx?: PiExtensionContext,
  ) => Promise<{
    content: Array<{ type: 'text'; text: string }>;
    details?: Record<string, unknown>;
    isError?: boolean;
  }>;
}

export interface PiExtensionAPI {
  registerTool: (tool: PiToolDefinition) => void;
  registerCommand?: (
    name: string,
    def: {
      description: string;
      handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
    },
  ) => void;
  on?: (
    event: string,
    handler: (event: unknown, ctx: PiExtensionContext) => Promise<void> | void,
  ) => void;
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'aborted' in (value as Record<string, unknown>) &&
    typeof (value as AbortSignal).addEventListener === 'function'
  );
}

function isPiContext(value: unknown): value is PiExtensionContext {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'sessionManager' in (value as Record<string, unknown>)
  );
}

/**
 * Extracts full pre-compaction history along Pi's active session branch.
 * Skips Pi's compaction and branch_summary nodes while preserving every
 * original message entry along the active tree path.
 */
export function extractPiEntries(sessionManager?: PiSessionManager): HistoryEntry[] {
  if (!sessionManager) return [];
  const rawEntries =
    typeof sessionManager.getBranch === 'function'
      ? sessionManager.getBranch()
      : typeof sessionManager.getEntries === 'function'
        ? sessionManager.getEntries()
        : [];

  const result: HistoryEntry[] = [];

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    if (!entry) continue;

    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      continue;
    }

    if (entry.type !== 'message' || !entry.message) continue;
    const msg = entry.message;
    const id = entry.id ?? `pi-${i + 1}`;
    const rawRole = (msg.role ?? '').toLowerCase();

    let role: HistoryRole;
    if (rawRole === 'user') {
      role = 'user';
    } else if (rawRole === 'toolresult' || rawRole === 'tool') {
      role = 'tool';
    } else if (rawRole === 'system') {
      role = 'system';
    } else {
      role = 'assistant';
    }

    const textParts: string[] = [];
    const attachments: AttachmentRef[] = [];

    if (typeof msg.content === 'string') {
      if (msg.content.trim()) textParts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part) continue;
        if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          textParts.push(part.text);
        } else if (part.type === 'image') {
          attachments.push({
            kind: 'image',
            mimeType: part.mimeType ?? 'image/unknown',
            data: typeof part.data === 'string' ? part.data : undefined,
            byteLength:
              typeof part.data === 'string' ? Math.floor((part.data.length * 3) / 4) : undefined,
          });
        } else if (part.type === 'toolCall' && part.name && part.name !== TOOL_NAME) {
          const argPreview =
            part.arguments !== undefined ? JSON.stringify(part.arguments).slice(0, 300) : '';
          textParts.push(`[tool_call: ${part.name}(${argPreview})]`);
        }
      }
    }

    if (textParts.length === 0 && attachments.length === 0) continue;

    result.push({
      id,
      role,
      content: textParts.join('\n'),
      toolName: msg.toolName,
      toolCallId: msg.toolCallId,
      attachments: attachments.length > 0 ? attachments : undefined,
      timestamp: msg.timestamp ?? entry.timestamp,
    });
  }

  return result;
}

export interface CreatePiExtensionOptions {
  config?: Partial<AskContextConfig>;
  engine?: AskContextEngine;
  fetchImpl?: typeof fetch;
}

export function createPiExtension(options: CreatePiExtensionOptions = {}) {
  const engine = options.engine ?? new AskContextEngine();

  return function askContextPiExtension(pi: PiExtensionAPI): void {
    let lastCtx: PiExtensionContext | undefined;

    pi.on?.('session_start', (_ev, ctx) => {
      lastCtx = ctx;
    });

    pi.registerTool({
      name: TOOL_NAME,
      label: TOOL_LABEL,
      description: TOOL_DESCRIPTION,
      parameters: buildToolJsonSchema({ includeRecentHint: false }),
      async execute(_toolCallId, params, signalOrCtx, _onUpdate, maybeCtx) {
        const signal = isAbortSignal(signalOrCtx) ? signalOrCtx : undefined;
        const ctx = maybeCtx ?? (isPiContext(signalOrCtx) ? signalOrCtx : lastCtx);
        const sessionManager = ctx?.sessionManager;

        const entries = extractPiEntries(sessionManager);
        const sessionKey =
          sessionManager?.getSessionId?.() ??
          sessionManager?.getSessionFile?.() ??
          'pi-session';

        try {
          const res = await engine.ask({
            entries,
            params,
            sessionKey,
            config: options.config,
            signal,
            fetchImpl: options.fetchImpl,
          });

          return {
            content: [{ type: 'text', text: res.answer }],
            details: {
              telemetry: res.telemetry,
              filePointerPath: res.filePointerPath,
            },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            content: [{ type: 'text', text: `ask_context error: ${msg}` }],
            isError: true,
          };
        }
      },
    });

    // Bonus slash command so users can manually query uncompressed history too.
    pi.registerCommand?.('ask-context', {
      description: 'Query full uncompressed session history via DeepSeek 1M',
      async handler(args, ctx) {
        const question = args.trim();
        if (!question) {
          ctx.ui?.notify?.('Usage: /ask-context <your question>', 'warning');
          return;
        }
        const entries = extractPiEntries(ctx.sessionManager);
        const sessionKey =
          ctx.sessionManager?.getSessionId?.() ??
          ctx.sessionManager?.getSessionFile?.() ??
          'pi-session';
        try {
          const res = await engine.ask({
            entries,
            params: { question },
            sessionKey,
            config: options.config,
            fetchImpl: options.fetchImpl,
          });
          ctx.ui?.notify?.(res.answer, 'info');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.ui?.notify?.(`ask_context error: ${msg}`, 'error');
        }
      },
    });
  };
}

export default createPiExtension();
