import { callLongContextModel, ContextOverflowError } from './client.js';
import { loadConfig } from './config.js';
import { applyFilePointerPolicy } from './file-pointer.js';
import {
  buildQueryMessage,
  computeNextCoarseFloor,
  filterHistoryEntries,
  serializeTranscript,
} from './serializer.js';
import type {
  AskContextResult,
  AskContextRunOptions,
  CacheTelemetry,
} from './types.js';

interface SessionRuntimeState {
  floorIndex: number;
  lastCacheHitRate: number | null;
  callCount: number;
}

const MAX_OVERFLOW_RETRIES = 2;

/**
 * Stateful coordinator keeping sticky coarse overflow floors and cache telemetry
 * per session key so repeat queries retain prefix cache locality.
 */
export class AskContextEngine {
  private readonly sessions = new Map<string, SessionRuntimeState>();

  getSessionFloor(sessionKey: string): number {
    return this.sessions.get(sessionKey)?.floorIndex ?? 0;
  }

  resetSession(sessionKey?: string): void {
    if (sessionKey) {
      this.sessions.delete(sessionKey);
    } else {
      this.sessions.clear();
    }
  }

  async ask(options: AskContextRunOptions): Promise<AskContextResult> {
    const config = loadConfig(options.config);
    const question = options.params.question?.trim();
    if (!question) {
      throw new Error('ask_context requires a non-empty "question" parameter.');
    }

    if (!config.apiKey) {
      throw new Error(
        'Missing API key for ask_context. Set DEEPSEEK_API_KEY or ASK_CONTEXT_API_KEY (or configure ~/.config/ask-your-context/config.json).',
      );
    }

    const filtered = filterHistoryEntries(options.entries);
    if (filtered.length === 0) {
      const emptyMsg =
        'NOT_FOUND: No conversation history is available to query yet in this session.';
      return {
        answer: emptyMsg,
        rawAnswer: emptyMsg,
        sessionKey: options.sessionKey,
        telemetry: {
          promptTokens: 0,
          completionTokens: 0,
          cacheHitTokens: null,
          cacheMissTokens: null,
          cacheHitRate: null,
          latencyMs: 0,
          entriesScanned: 0,
          entriesSkippedByFloor: 0,
          estimatedTranscriptTokens: 0,
          overflowRetries: 0,
        },
      };
    }

    const sessionKey = options.sessionKey ?? 'default';
    let state = this.sessions.get(sessionKey);
    if (!state) {
      state = { floorIndex: 0, lastCacheHitRate: null, callCount: 0 };
      this.sessions.set(sessionKey, state);
    }

    const serializeOpts = {
      maxToolOutputChars: config.maxToolOutputChars,
      redactSecrets: config.redactSecrets,
    };

    const isEarlyScope = options.params.scope === 'early' && state.floorIndex > 0;
    let activeFloor = isEarlyScope ? 0 : state.floorIndex;
    const activeCeil = isEarlyScope ? state.floorIndex : undefined;

    let serialized = serializeTranscript(filtered, {
      ...serializeOpts,
      floorIndex: activeFloor,
      ceilIndex: activeCeil,
    });

    // Proactive coarse-block floor advance only when soft budget is exceeded.
    // Advances in coarse `overflowStepTokens` steps and sticks to preserve prefix cache.
    if (!isEarlyScope && serialized.estimatedTokens > config.softContextTokenBudget) {
      const excess = serialized.estimatedTokens - config.softContextTokenBudget;
      const step = Math.max(config.overflowStepTokens, excess + Math.floor(config.overflowStepTokens * 0.5));
      activeFloor = computeNextCoarseFloor(filtered, activeFloor, step, serializeOpts);
      state.floorIndex = activeFloor;
      serialized = serializeTranscript(filtered, {
        ...serializeOpts,
        floorIndex: activeFloor,
      });
    }

    const queryMessage = buildQueryMessage({ ...options.params, question });
    let overflowRetries = 0;
    let modelResponse;

    while (true) {
      try {
        modelResponse = await callLongContextModel({
          config,
          transcriptBody: serialized.body,
          queryMessage,
          signal: options.signal,
          fetchImpl: options.fetchImpl,
        });
        break;
      } catch (err) {
        if (
          err instanceof ContextOverflowError &&
          overflowRetries < MAX_OVERFLOW_RETRIES &&
          serialized.entriesIncluded > 2
        ) {
          overflowRetries++;
          const computedExcess =
            err.actualTokens && err.limitTokens && err.actualTokens > err.limitTokens
              ? err.actualTokens - err.limitTokens
              : 0;
          const dropTokens = Math.max(
            config.overflowStepTokens,
            computedExcess + Math.floor(config.overflowStepTokens * 0.5),
          );
          const nextFloor = computeNextCoarseFloor(
            filtered,
            activeFloor,
            dropTokens,
            serializeOpts,
          );
          if (nextFloor <= activeFloor) {
            throw err;
          }
          activeFloor = nextFloor;
          if (!isEarlyScope) {
            state.floorIndex = activeFloor;
          }
          options.onLog?.(
            'warn',
            `ask_context overflow retry #${overflowRetries}: advancing sticky floor to index ${activeFloor} (dropping ~${dropTokens} tokens)`,
          );
          serialized = serializeTranscript(filtered, {
            ...serializeOpts,
            floorIndex: activeFloor,
            ceilIndex: activeCeil,
          });
          continue;
        }
        throw err;
      }
    }

    const cacheHitRate =
      modelResponse.cacheHitTokens !== null && modelResponse.promptTokens > 0
        ? modelResponse.cacheHitTokens / modelResponse.promptTokens
        : null;

    if (
      state.callCount > 0 &&
      cacheHitRate !== null &&
      cacheHitRate < 0.5 &&
      (config.debug || options.onLog)
    ) {
      options.onLog?.(
        'warn',
        `ask_context cache hit rate dropped to ${Math.round(cacheHitRate * 100)}% on call #${state.callCount + 1}`,
      );
    }

    state.callCount++;
    state.lastCacheHitRate = cacheHitRate;

    const telemetry: CacheTelemetry = {
      promptTokens: modelResponse.promptTokens,
      completionTokens: modelResponse.completionTokens,
      cacheHitTokens: modelResponse.cacheHitTokens,
      cacheMissTokens: modelResponse.cacheMissTokens,
      cacheHitRate,
      latencyMs: modelResponse.latencyMs,
      entriesScanned: serialized.entriesIncluded,
      entriesSkippedByFloor: serialized.entriesSkippedByFloor,
      estimatedTranscriptTokens: serialized.estimatedTokens,
      overflowRetries,
    };

    const pointerResult = applyFilePointerPolicy(modelResponse.text, {
      inlineLimitChars: config.inlineLimitChars,
      allowFilePointer: config.allowFilePointer,
      sessionKey,
      tempDir: config.tempDir,
    });

    const footer = config.showTelemetryFooter ? formatTelemetryFooter(telemetry) : '';
    const answer = footer ? `${pointerResult.body}\n\n${footer}` : pointerResult.body;

    return {
      answer,
      rawAnswer: modelResponse.text,
      filePointerPath: pointerResult.filePointerPath,
      telemetry,
      sessionKey,
    };
  }
}

export function formatTelemetryFooter(t: CacheTelemetry): string {
  const kTokens =
    t.promptTokens > 0
      ? `${(t.promptTokens / 1000).toFixed(1)}k`
      : `~${(t.estimatedTranscriptTokens / 1000).toFixed(1)}k`;
  const cachePart =
    t.cacheHitRate !== null ? ` | cache ${Math.round(t.cacheHitRate * 100)}%` : '';
  const floorPart =
    t.entriesSkippedByFloor > 0
      ? ` | skipped oldest ${t.entriesSkippedByFloor} (use scope="early" to inspect)`
      : '';
  const latencySec = (t.latencyMs / 1000).toFixed(1);
  return `[ask_context: ${t.entriesScanned} msgs (${kTokens} tok)${cachePart} | ${latencySec}s${floorPart}]`;
}

export const defaultEngine = new AskContextEngine();

export async function askContext(
  options: AskContextRunOptions,
): Promise<AskContextResult> {
  return defaultEngine.ask(options);
}
