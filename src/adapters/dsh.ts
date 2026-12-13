import { loadConfig } from '../core/config.js';
import { AskContextEngine } from '../core/engine.js';
import {
  buildToolJsonSchema,
  TOOL_DESCRIPTION,
  TOOL_NAME,
} from '../core/tool-spec.js';
import type {
  AskContextConfig,
  AskContextParams,
  AttachmentRef,
  HistoryEntry,
  HistoryRole,
} from '../core/types.js';

/**
 * Structural types matching DeepSeek Harness v0.3.0 (and backward-compatible with v0.1/v0.2).
 * Keeps zero hard runtime dependencies on @deepseek-ai/* packages.
 */
export interface DshSessionLike {
  readonly id?: string;
  readonly header?: {
    readonly id?: string;
    readonly cwd?: string;
  };
  /** Preferred v0.3.0 async snapshot API returning full append-only SessionEvent[] from seq 0. */
  readEvents?: (fromSeq?: number, toSeqExclusive?: number) => Promise<readonly unknown[]>;
  /** Legacy synchronous snapshot API (deprecated in v0.3.0, retained for v0.1/v0.2 compatibility). */
  snapshotEvents?: (fromSeq?: number, toSeqExclusive?: number) => readonly unknown[];
  getEvents?: () => Promise<readonly unknown[]> | readonly unknown[];
  getMessages?: () => Promise<readonly unknown[]> | readonly unknown[];
}

export interface DshAgentLike {
  readonly session?: DshSessionLike;
  readonly sessionId?: string;
  getMessages?: () => Promise<readonly unknown[]> | readonly unknown[];
}

export interface DshToolRunContext {
  readonly callId?: string;
  readonly name?: string;
  readonly signal?: AbortSignal;
  readonly agent?: DshAgentLike;
  /** Legacy/custom runtimes may expose session/sessionId/cwd directly on exec. */
  readonly session?: DshSessionLike;
  readonly sessionId?: string;
  readonly cwd?: string;
}

export interface DshSessionQueryService {
  readSession?: (sessionId: string) => Promise<unknown> | unknown;
  filterEvents?: (query: { sessionId: string }) => Promise<unknown[]> | unknown[];
  listSessions?: (query?: { cwd?: string; limit?: number }) => Promise<unknown[]> | unknown[];
}

export interface DshSessionLogService {
  read?: (sessionId: string) => Promise<unknown[]> | unknown[];
  getEvents?: (sessionId: string) => Promise<unknown[]> | unknown[];
}

export interface DshToolRegistry {
  register: (tool: unknown) => unknown;
}

export interface DshContext {
  tools: DshToolRegistry;
  /** Cordis 4.x safe accessor for optional sibling services (direct property access throws without `inject`). */
  get?: (name: string) => unknown;
  sessionQuery?: DshSessionQueryService;
  sessionLog?: DshSessionLogService;
  logger?:
    | ((name: string) => { debug?: (msg: string) => void; warn?: (msg: string) => void })
    | { debug?: (msg: string) => void; warn?: (msg: string) => void };
}

function getOptionalService<T>(
  ctx: DshContext,
  serviceName: 'sessionQuery' | 'sessionLog',
): T | undefined {
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(serviceName) as T | undefined;
    } catch {
      return undefined;
    }
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[serviceName] as T | undefined;
  } catch {
    return undefined;
  }
}

export const name = 'ask-your-context';

/**
 * Cordis 4.x dependency injection declaration.
 * Only `tools` is required because v0.3.0 supplies the full append-only log directly via
 * `exec.agent.session.readEvents()`, without requiring `sessionQuery` to be mounted.
 */
export const inject = ['tools'] as const;

function isSurfaceReplacement(surfaceOp: unknown): boolean {
  return (
    Boolean(surfaceOp) &&
    typeof surfaceOp === 'object' &&
    (surfaceOp as Record<string, unknown>)['op'] === 'replace'
  );
}

function extractDshAttachment(
  kind: string,
  block: Record<string, unknown>,
): AttachmentRef {
  const att =
    block['attachment'] && typeof block['attachment'] === 'object'
      ? (block['attachment'] as Record<string, unknown>)
      : block;

  const id = typeof att['id'] === 'string' ? att['id'] : undefined;
  const sha256 =
    typeof att['sha256'] === 'string'
      ? att['sha256']
      : typeof att['digest'] === 'string'
        ? att['digest']
        : undefined;
  const mimeType =
    typeof att['mediaType'] === 'string'
      ? att['mediaType']
      : typeof att['mimeType'] === 'string'
        ? att['mimeType']
        : undefined;
  const attName =
    typeof att['filename'] === 'string'
      ? att['filename']
      : typeof att['name'] === 'string'
        ? att['name']
        : undefined;
  const byteLength =
    typeof att['byteSize'] === 'number'
      ? att['byteSize']
      : typeof att['size'] === 'number'
        ? att['size']
        : typeof att['byteLength'] === 'number'
          ? att['byteLength']
          : undefined;
  const data =
    typeof att['data'] === 'string'
      ? att['data']
      : typeof att['url'] === 'string'
        ? att['url']
        : id;

  return {
    kind,
    mimeType,
    name: attName,
    byteLength,
    sha256,
    data,
  };
}

function extractTextFromDshContent(content: unknown): {
  text: string;
  attachments: AttachmentRef[];
} {
  const attachments: AttachmentRef[] = [];
  if (typeof content === 'string') {
    return { text: content, attachments };
  }
  if (!Array.isArray(content)) {
    if (content && typeof content === 'object') {
      const obj = content as Record<string, unknown>;
      if (typeof obj['text'] === 'string') return { text: obj['text'], attachments };
      return { text: JSON.stringify(content), attachments };
    }
    return { text: '', attachments };
  }

  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      if (item.trim()) parts.push(item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const type = String(obj['type'] ?? '').toLowerCase();

    if (type === 'text' && typeof obj['text'] === 'string') {
      if (obj['text'].trim()) parts.push(obj['text']);
    } else if (type === 'image' || type === 'image_url' || type === 'file') {
      attachments.push(extractDshAttachment(type, obj));
    } else if (type === 'tool-call') {
      const toolName = typeof obj['name'] === 'string' ? obj['name'] : 'tool';
      if (toolName !== TOOL_NAME) {
        const argStr =
          typeof obj['arguments'] === 'string'
            ? obj['arguments'].slice(0, 300)
            : obj['arguments'] !== undefined
              ? JSON.stringify(obj['arguments']).slice(0, 300)
              : '';
        parts.push(`[tool_call: ${toolName}(${argStr})]`);
      }
    } else if (type === 'reasoning') {
      // Skip model chain-of-thought reasoning blocks to avoid noise/bloat
      continue;
    } else if (typeof obj['text'] === 'string' && obj['text'].trim()) {
      parts.push(obj['text']);
    }
  }

  return { text: parts.join('\n'), attachments };
}

/**
 * Normalizes DeepSeek Harness session events into HistoryEntry[].
 *
 * Supports:
 * - Official DSH v0.3.0 event-sourced SessionEvent log:
 *   `user/message`, `assistant/message`, `tool/call`, `tool/result`
 *   (skipping compaction replacement nodes where `surfaceOp.op === 'replace'` and `system/message`)
 * - Legacy / custom event or message shapes for backward compatibility.
 */
export function normalizeDshEvents(raw: unknown): HistoryEntry[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj['events'])) list = obj['events'];
    else if (Array.isArray(obj['messages'])) list = obj['messages'];
    else if (Array.isArray(obj['entries'])) list = obj['entries'];
  }

  const out: HistoryEntry[] = [];
  const toolNameByCallId = new Map<string, string>();

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const eventType = String(rec['type'] ?? '').toLowerCase();

    // Skip DSH compaction surface replacements (`{ op: 'replace', startSeq, endSeq }`)
    if (isSurfaceReplacement(rec['surfaceOp'])) {
      continue;
    }

    // Skip compaction / summary markers
    if (
      eventType.includes('compaction') ||
      eventType.includes('summary') ||
      rec['isCompaction'] === true
    ) {
      continue;
    }

    const seqId =
      typeof rec['seq'] === 'number'
        ? `dsh-seq-${rec['seq']}`
        : String(rec['id'] ?? `dsh-${i + 1}`);
    const timestamp =
      typeof rec['time'] === 'number' || typeof rec['time'] === 'string'
        ? rec['time']
        : typeof rec['timestamp'] === 'number' || typeof rec['timestamp'] === 'string'
          ? rec['timestamp']
          : undefined;

    // --- Official DSH v0.3.0 SessionEvent variants ---
    if (eventType === 'tool/call') {
      const data = rec['data'] as Record<string, unknown> | undefined;
      if (data && typeof data === 'object') {
        const callId = typeof data['callId'] === 'string' ? data['callId'] : '';
        const callName = typeof data['name'] === 'string' ? data['name'] : '';
        if (callId && callName) toolNameByCallId.set(callId, callName);
      }
      continue;
    }

    if (eventType === 'user/message') {
      const data = rec['data'] as Record<string, unknown> | undefined;
      if (!data || typeof data !== 'object') continue;
      const { text, attachments } = extractTextFromDshContent(data['content']);
      if (!text.trim() && attachments.length === 0) continue;
      out.push({
        id: typeof data['id'] === 'string' ? data['id'] : seqId,
        role: 'user',
        content: text,
        attachments: attachments.length > 0 ? attachments : undefined,
        timestamp,
      });
      continue;
    }

    if (eventType === 'assistant/message') {
      const data = rec['data'] as Record<string, unknown> | undefined;
      const message =
        data?.['message'] && typeof data['message'] === 'object'
          ? (data['message'] as Record<string, unknown>)
          : data;
      if (!message || typeof message !== 'object') continue;
      const { text, attachments } = extractTextFromDshContent(message['content']);
      if (!text.trim() && attachments.length === 0) continue;
      out.push({
        id: typeof message['id'] === 'string' ? message['id'] : seqId,
        role: 'assistant',
        content: text,
        attachments: attachments.length > 0 ? attachments : undefined,
        timestamp,
      });
      continue;
    }

    if (eventType === 'tool/result') {
      const data = rec['data'] as Record<string, unknown> | undefined;
      const message =
        data?.['message'] && typeof data['message'] === 'object'
          ? (data['message'] as Record<string, unknown>)
          : data;
      if (!message || typeof message !== 'object') continue;
      const source = message['source'] as Record<string, unknown> | undefined;
      const callId =
        typeof message['toolCallId'] === 'string'
          ? message['toolCallId']
          : typeof source?.['callId'] === 'string'
            ? source['callId']
            : '';
      const toolName =
        (callId ? toolNameByCallId.get(callId) : undefined) ??
        (typeof message['toolName'] === 'string' ? message['toolName'] : undefined) ??
        'tool';
      const { text, attachments } = extractTextFromDshContent(message['content']);
      if (!text.trim() && attachments.length === 0) continue;
      out.push({
        id: typeof message['id'] === 'string' ? message['id'] : seqId,
        role: 'tool',
        toolName,
        toolCallId: callId || undefined,
        content: text,
        attachments: attachments.length > 0 ? attachments : undefined,
        timestamp,
      });
      continue;
    }

    // Ignore non-conversation DSH lifecycle events
    if (
      eventType.startsWith('turn/') ||
      eventType.startsWith('step/') ||
      eventType.startsWith('request/') ||
      eventType.startsWith('session/') ||
      eventType.startsWith('system/') ||
      eventType.startsWith('developer/') ||
      eventType === 'assistant/attempt' ||
      eventType.startsWith('plugin:')
    ) {
      continue;
    }

    // --- Fallback: generic / legacy DSH message or event shapes ---
    const payload =
      rec['payload'] && typeof rec['payload'] === 'object'
        ? (rec['payload'] as Record<string, unknown>)
        : rec['message'] && typeof rec['message'] === 'object'
          ? (rec['message'] as Record<string, unknown>)
          : rec['data'] && typeof rec['data'] === 'object'
            ? (rec['data'] as Record<string, unknown>)
            : rec;

    const rawRole = String(
      payload['role'] ??
        (eventType.includes('user')
          ? 'user'
          : eventType.includes('tool')
            ? 'tool'
            : eventType.includes('assistant')
              ? 'assistant'
              : ''),
    ).toLowerCase();

    if (!rawRole) continue;

    const role: HistoryRole =
      rawRole === 'user'
        ? 'user'
        : rawRole === 'tool' || rawRole === 'tool_result'
          ? 'tool'
          : rawRole === 'system' || rawRole === 'developer'
            ? 'system'
            : 'assistant';

    const rawContent =
      payload['content'] ?? payload['text'] ?? payload['output'] ?? payload['result'] ?? '';
    const { text, attachments } = extractTextFromDshContent(rawContent);
    if (!text.trim() && attachments.length === 0) continue;

    const toolName =
      typeof payload['toolName'] === 'string'
        ? payload['toolName']
        : typeof payload['name'] === 'string' && role === 'tool'
          ? payload['name']
          : undefined;

    out.push({
      id: String(rec['id'] ?? payload['id'] ?? seqId),
      role,
      content: text,
      toolName,
      attachments: attachments.length > 0 ? attachments : undefined,
      timestamp,
    });
  }

  return out;
}

async function resolveDshSessionId(
  ctx: DshContext,
  exec?: DshToolRunContext,
): Promise<string | undefined> {
  const liveSession = exec?.agent?.session ?? exec?.session;
  const direct =
    liveSession?.id ??
    liveSession?.header?.id ??
    exec?.sessionId ??
    exec?.agent?.sessionId;
  if (direct) return direct;

  const sessionQuery = getOptionalService<DshSessionQueryService>(ctx, 'sessionQuery');
  if (sessionQuery?.listSessions) {
    try {
      const cwd = liveSession?.header?.cwd ?? exec?.cwd;
      const sessions = await sessionQuery.listSessions({ cwd, limit: 1 });
      const first = Array.isArray(sessions)
        ? (sessions[0] as Record<string, unknown> | undefined)
        : undefined;
      if (first && typeof first['id'] === 'string') return first['id'];
      if (first && typeof first['sessionId'] === 'string') return first['sessionId'];
    } catch {
      // ignore fallback error
    }
  }
  return undefined;
}

async function loadDshHistory(
  ctx: DshContext,
  exec?: DshToolRunContext,
): Promise<{ sessionId: string; entries: HistoryEntry[] }> {
  const liveSession = exec?.agent?.session ?? exec?.session;
  const sessionId = (await resolveDshSessionId(ctx, exec)) ?? 'dsh-session';

  // 1. Official DSH v0.3.0 primary path: read full append-only SessionEvent[] directly from live session
  if (liveSession?.readEvents) {
    try {
      const raw = await liveSession.readEvents(0);
      const entries = normalizeDshEvents(raw);
      if (entries.length > 0) return { sessionId, entries };
    } catch {
      // fall through
    }
  }

  // 2. Legacy synchronous snapshotEvents (v0.1 / v0.2)
  if (liveSession?.snapshotEvents) {
    try {
      const raw = liveSession.snapshotEvents(0);
      const entries = normalizeDshEvents(raw);
      if (entries.length > 0) return { sessionId, entries };
    } catch {
      // fall through
    }
  }

  // 3. Optional ctx.get('sessionQuery') service (safe under Cordis 4.2 strict service access)
  const sessionQuery = getOptionalService<DshSessionQueryService>(ctx, 'sessionQuery');
  if (sessionQuery?.readSession && sessionId !== 'dsh-session') {
    try {
      const raw = await sessionQuery.readSession(sessionId);
      const entries = normalizeDshEvents(raw);
      if (entries.length > 0) return { sessionId, entries };
    } catch {
      // fall through
    }
  }

  if (sessionQuery?.filterEvents && sessionId !== 'dsh-session') {
    try {
      const raw = await sessionQuery.filterEvents({ sessionId });
      const entries = normalizeDshEvents(raw);
      if (entries.length > 0) return { sessionId, entries };
    } catch {
      // fall through
    }
  }

  // 4. Optional ctx.get('sessionLog') service
  const sessionLog = getOptionalService<DshSessionLogService>(ctx, 'sessionLog');
  if (sessionLog?.read && sessionId !== 'dsh-session') {
    try {
      const raw = await sessionLog.read(sessionId);
      const entries = normalizeDshEvents(raw);
      if (entries.length > 0) return { sessionId, entries };
    } catch {
      // fall through
    }
  }

  if (sessionLog?.getEvents && sessionId !== 'dsh-session') {
    try {
      const raw = await sessionLog.getEvents(sessionId);
      const entries = normalizeDshEvents(raw);
      if (entries.length > 0) return { sessionId, entries };
    } catch {
      // fall through
    }
  }

  // 5. Fallback generic session/agent hooks
  const directLoaders = [
    () => liveSession?.getEvents?.(),
    () => liveSession?.getMessages?.(),
    () => exec?.agent?.getMessages?.(),
  ];
  for (const loader of directLoaders) {
    try {
      const raw = await loader();
      if (raw) {
        const entries = normalizeDshEvents(raw);
        if (entries.length > 0) return { sessionId, entries };
      }
    } catch {
      // fall through
    }
  }

  return { sessionId, entries: [] };
}

function resolveLogger(ctx: DshContext): {
  debug?: (msg: string) => void;
  warn?: (msg: string) => void;
} | undefined {
  try {
    if (typeof ctx.logger === 'function') return ctx.logger('ask-your-context');
    if (ctx.logger && typeof ctx.logger === 'object') return ctx.logger;
  } catch {
    // Ignore strict Cordis service access if logger is unavailable
  }
  return undefined;
}

export interface DshPluginOptions extends Partial<AskContextConfig> {
  engine?: AskContextEngine;
  fetchImpl?: typeof fetch;
}

/**
 * Builds a v0.3.0-compliant ToolDefinition ready for `ctx.tools.register(...)`.
 *
 * Key v0.3.0 contract guarantees:
 * - `parameters` is a validated raw ObjectJsonSchema (`dsh-tools/json-schema.ts` subset)
 * - `host: 'independent'` so calls succeed regardless of local/remote execution host selection
 * - `isConcurrencySafe: () => true` (function classifier, not boolean)
 * - `timeoutMs` declared as a positive finite number
 * - `output: { schema: { type: 'string' }, render }` passes `assertToolDefinition`
 */
export function createDshToolDefinition(ctx: DshContext, config: DshPluginOptions = {}) {
  const { engine: customEngine, fetchImpl, ...configOverrides } = config;
  const engine = customEngine ?? new AskContextEngine();
  const resolvedConfig = loadConfig(configOverrides);
  const logger = resolveLogger(ctx);

  return {
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: buildToolJsonSchema({ includeRecentHint: false }),
    host: 'independent' as const,
    timeoutMs: resolvedConfig.timeoutMs,
    isConcurrencySafe: (_args?: unknown): boolean => true,
    output: {
      schema: { type: 'string' as const },
      render: (_args: unknown, value: unknown) => [
        { type: 'text' as const, text: typeof value === 'string' ? value : String(value ?? '') },
      ],
    },
    async execute(rawArgs: unknown, exec?: DshToolRunContext): Promise<string> {
      const args =
        rawArgs && typeof rawArgs === 'object'
          ? (rawArgs as Partial<AskContextParams>)
          : {};
      const question = typeof args.question === 'string' ? args.question.trim() : '';
      if (!question) {
        throw new Error('ask_context requires a non-empty string "question" argument.');
      }

      const { sessionId, entries } = await loadDshHistory(ctx, exec);
      const res = await engine.ask({
        entries,
        params: {
          question,
          focus: typeof args.focus === 'string' ? args.focus : undefined,
          need_verbatim: typeof args.need_verbatim === 'boolean' ? args.need_verbatim : undefined,
          scope: args.scope === 'early' ? 'early' : 'default',
        },
        sessionKey: `dsh:${sessionId}`,
        config: configOverrides,
        signal: exec?.signal,
        fetchImpl,
        onLog: (level, message) => {
          if (level === 'warn') logger?.warn?.(message);
          else logger?.debug?.(message);
        },
      });
      return res.answer;
    },
  };
}

/**
 * Cordis plugin entry point for DeepSeek Harness (`ask-your-context/dsh`).
 */
export function apply(ctx: DshContext, config: DshPluginOptions = {}): void {
  ctx.tools.register(createDshToolDefinition(ctx, config));
}

export default {
  name,
  inject,
  apply,
};
