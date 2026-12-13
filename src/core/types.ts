export type HistoryRole = 'user' | 'assistant' | 'tool' | 'system';

export interface AttachmentRef {
  kind: string;
  mimeType?: string;
  name?: string;
  /** Raw text/base64 payload used only to derive a deterministic SHA-256 fingerprint. */
  data?: string;
  byteLength?: number;
  sha256?: string;
}

export interface HistoryEntry {
  id: string;
  role: HistoryRole;
  content: string;
  toolName?: string;
  toolCallId?: string;
  attachments?: AttachmentRef[];
  timestamp?: string | number;
  /** Marks host-generated compaction/summary entries that should be skipped. */
  isCompaction?: boolean;
}

export interface AskContextParams {
  question: string;
  focus?: string;
  need_verbatim?: boolean;
  /** Optional hint used by MCP multi-window disambiguation. */
  recent_hint?: string;
  /** Optional scope to inspect history earlier than a sticky overflow floor. */
  scope?: 'default' | 'early';
}

export interface AskContextConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  maxToolOutputChars: number;
  inlineLimitChars: number;
  allowFilePointer: boolean;
  redactSecrets: boolean;
  maxResponseTokens: number;
  softContextTokenBudget: number;
  overflowStepTokens: number;
  showTelemetryFooter: boolean;
  temperature: number;
  debug: boolean;
  tempDir?: string;
}

export interface CacheTelemetry {
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  cacheHitRate: number | null;
  latencyMs: number;
  entriesScanned: number;
  entriesSkippedByFloor: number;
  estimatedTranscriptTokens: number;
  overflowRetries: number;
}

export interface AskContextResult {
  answer: string;
  rawAnswer: string;
  filePointerPath?: string;
  telemetry: CacheTelemetry;
  sessionKey?: string;
}

export interface AskContextRunOptions {
  entries: HistoryEntry[];
  params: AskContextParams;
  sessionKey?: string;
  config?: Partial<AskContextConfig>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onLog?: (level: 'debug' | 'warn', message: string) => void;
}
