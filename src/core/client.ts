import {
  DEEPSEEK_SYSTEM_PROMPT,
  STATIC_ASSISTANT_ACK,
} from './tool-spec.js';
import type { AskContextConfig } from './types.js';

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504, 529]);
const MAX_TRANSIENT_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 750;
const MAX_RETRY_DELAY_MS = 5_000;

export interface ModelCallRequest {
  config: AskContextConfig;
  transcriptBody: string;
  queryMessage: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Override backoff base delay (ms); primarily for deterministic unit tests. */
  retryBaseDelayMs?: number;
}

export interface ModelCallResponse {
  text: string;
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  latencyMs: number;
}

export class ContextOverflowError extends Error {
  readonly actualTokens?: number;
  readonly limitTokens?: number;
  readonly status: number;

  constructor(
    message: string,
    status: number,
    actualTokens?: number,
    limitTokens?: number,
  ) {
    super(message);
    this.name = 'ContextOverflowError';
    this.status = status;
    this.actualTokens = actualTokens;
    this.limitTokens = limitTokens;
  }
}

/**
 * Parses common OpenAI / DeepSeek / vLLM context-length overflow errors
 * so the engine can compute an informed coarse floor step.
 */
export function parseContextOverflowError(
  status: number,
  bodyText: string,
): { isOverflow: boolean; actualTokens?: number; limitTokens?: number } {
  const lower = bodyText.toLowerCase();
  const isOverflow =
    (status === 400 || status === 413 || status === 422) &&
    (lower.includes('context_length_exceeded') ||
      lower.includes('maximum context length') ||
      lower.includes('context length') ||
      lower.includes('too many tokens') ||
      lower.includes('prompt is too long') ||
      lower.includes('input is too long'));

  if (!isOverflow) return { isOverflow: false };

  let limitTokens: number | undefined;
  let actualTokens: number | undefined;

  const limitMatch = bodyText.match(
    /(?:maximum context length is|max(?:imum)?\s+tokens?\s*(?:is|:)?\s*|limit\s*(?:is|:)?\s*)(\d{4,9})/i,
  );
  if (limitMatch?.[1]) {
    limitTokens = Number.parseInt(limitMatch[1], 10);
  }

  const actualMatch = bodyText.match(
    /(?:resulted in|requested|received|prompt has|input has|length is)\s*(\d{4,9})\s*tokens?/i,
  );
  if (actualMatch?.[1]) {
    actualTokens = Number.parseInt(actualMatch[1], 10);
  }

  return { isOverflow: true, actualTokens, limitTokens };
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), MAX_RETRY_DELAY_MS);
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(delta, MAX_RETRY_DELAY_MS);
  }
  return null;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('ask_context aborted by caller'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('ask_context aborted by caller'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    // DeepSeek Context Caching telemetry
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
    // OpenAI / compatible prompt cache telemetry
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
  error?: {
    message?: string;
    code?: string;
  };
}

/**
 * Calls an OpenAI-compatible Chat Completions endpoint (default: DeepSeek 1M).
 *
 * Message layout enforces strict role alternation (system -> user -> assistant -> user)
 * AND puts the append-only transcript in messages[1] so every repeat call maximizes
 * server-side prefix cache hits across DeepSeek, OpenAI, and compatible providers.
 *
 * Automatically retries transient 429 / 5xx responses with bounded backoff while
 * respecting `Retry-After` and the caller's `AbortSignal`.
 */
export async function callLongContextModel(
  req: ModelCallRequest,
): Promise<ModelCallResponse> {
  const fetchFn = req.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('Global fetch is not available in this Node.js runtime (requires Node >= 20).');
  }

  const endpoint = `${req.config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const payload = {
    model: req.config.model,
    temperature: req.config.temperature,
    max_tokens: req.config.maxResponseTokens,
    messages: [
      {
        role: 'system',
        content: DEEPSEEK_SYSTEM_PROMPT,
      },
      {
        role: 'user',
        content: `<conversation_transcript>\n${req.transcriptBody}</conversation_transcript>`,
      },
      {
        role: 'assistant',
        content: STATIC_ASSISTANT_ACK,
      },
      {
        role: 'user',
        content: req.queryMessage,
      },
    ],
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort(new Error(`ask_context request timed out after ${req.config.timeoutMs}ms`));
  }, req.config.timeoutMs);

  const onExternalAbort = (): void => {
    controller.abort(req.signal?.reason ?? new Error('ask_context aborted by caller'));
  };
  if (req.signal) {
    if (req.signal.aborted) {
      clearTimeout(timeoutId);
      throw new Error('ask_context aborted by caller');
    }
    req.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const startedAt = Date.now();
  const baseDelay = req.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const serializedBody = JSON.stringify(payload);

  try {
    let response!: Response;
    let rawBody = '';

    for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
      response = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${req.config.apiKey}`,
        },
        body: serializedBody,
        signal: controller.signal,
      });

      rawBody = await response.text();
      if (response.ok) break;

      if (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < MAX_TRANSIENT_RETRIES) {
        const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null);
        const delayMs =
          retryAfterMs ?? Math.min(baseDelay * Math.pow(2, attempt), MAX_RETRY_DELAY_MS);
        await sleepWithAbort(delayMs, controller.signal);
        continue;
      }

      const overflow = parseContextOverflowError(response.status, rawBody);
      if (overflow.isOverflow) {
        throw new ContextOverflowError(
          `Upstream context length exceeded (HTTP ${response.status}): ${rawBody.slice(0, 300)}`,
          response.status,
          overflow.actualTokens,
          overflow.limitTokens,
        );
      }
      throw new Error(
        `Long-context model API failed (HTTP ${response.status}): ${rawBody.slice(0, 400)}`,
      );
    }

    const latencyMs = Date.now() - startedAt;

    let parsed: OpenAIChatResponse;
    try {
      parsed = JSON.parse(rawBody) as OpenAIChatResponse;
    } catch {
      throw new Error(`Failed to parse model API JSON response: ${rawBody.slice(0, 200)}`);
    }

    const content = parsed.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error('Long-context model returned an empty response.');
    }

    const usage = parsed.usage;
    const promptTokens = usage?.prompt_tokens ?? 0;
    const completionTokens = usage?.completion_tokens ?? 0;

    let cacheHitTokens: number | null = null;
    let cacheMissTokens: number | null = null;

    if (typeof usage?.prompt_cache_hit_tokens === 'number') {
      cacheHitTokens = usage.prompt_cache_hit_tokens;
      cacheMissTokens =
        typeof usage.prompt_cache_miss_tokens === 'number'
          ? usage.prompt_cache_miss_tokens
          : Math.max(0, promptTokens - cacheHitTokens);
    } else if (typeof usage?.prompt_tokens_details?.cached_tokens === 'number') {
      cacheHitTokens = usage.prompt_tokens_details.cached_tokens;
      cacheMissTokens = Math.max(0, promptTokens - cacheHitTokens);
    }

    return {
      text: content.trim(),
      promptTokens,
      completionTokens,
      cacheHitTokens,
      cacheMissTokens,
      latencyMs,
    };
  } finally {
    clearTimeout(timeoutId);
    req.signal?.removeEventListener('abort', onExternalAbort);
  }
}
