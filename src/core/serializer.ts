import crypto from 'node:crypto';
import { redactSecrets } from './redact.js';
import { TOOL_NAME } from './tool-spec.js';
import type { AskContextParams, AttachmentRef, HistoryEntry } from './types.js';

export interface SerializeOptions {
  maxToolOutputChars: number;
  redactSecrets: boolean;
  /** Skip the first `floorIndex` filtered entries (for sticky coarse-block overflow recovery). */
  floorIndex?: number;
  /** Optional exclusive upper bound on filtered entries (used when scope === 'early'). */
  ceilIndex?: number;
}

export interface SerializedBlock {
  anchor: string;
  index: number;
  text: string;
  estimatedTokens: number;
}

export interface SerializedTranscript {
  /** Strictly append-only prefix body for entries in [floorIndex, ceilIndex). */
  body: string;
  blocks: SerializedBlock[];
  totalFilteredEntries: number;
  entriesIncluded: number;
  entriesSkippedByFloor: number;
  estimatedTokens: number;
}

/**
 * Fast, deterministic CJK + Latin/code token estimator.
 * - CJK characters roughly average ~0.7 tokens/char
 * - ASCII / Latin / code roughly average ~0.28 tokens/char
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 0.75 + other * 0.28);
}

/**
 * Formats a permanent zero-padded anchor ID (m0001..m9999, then m10000...).
 */
export function formatAnchor(ordinal1Based: number): string {
  return `m${String(ordinal1Based).padStart(4, '0')}`;
}

/**
 * Formats an attachment deterministically using a SHA-256 content fingerprint
 * so media placeholders never change across turns and never break prefix caches.
 */
export function formatAttachmentPlaceholder(att: AttachmentRef): string {
  const digest =
    att.sha256 && att.sha256.length >= 12
      ? att.sha256.slice(0, 12)
      : crypto
          .createHash('sha256')
          .update(att.data ?? `${att.kind}:${att.mimeType ?? ''}:${att.name ?? ''}:${att.byteLength ?? 0}`)
          .digest('hex')
          .slice(0, 12);

  const label = att.mimeType || att.kind || 'binary';
  const sizePart =
    typeof att.byteLength === 'number' && att.byteLength > 0
      ? ` ${formatBytes(att.byteLength)}`
      : '';
  const namePart = att.name ? ` name=${JSON.stringify(att.name)}` : '';

  return `[attachment: ${label}${namePart} sha256:${digest}${sizePart}]`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Deterministic head+tail truncation for oversized tool outputs only.
 * User and assistant messages are preserved verbatim.
 */
export function truncateToolContent(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.65);
  const tailChars = Math.max(0, maxChars - headChars);
  const omitted = text.length - headChars - tailChars;
  const head = text.slice(0, headChars);
  const tail = tailChars > 0 ? text.slice(text.length - tailChars) : '';
  return `${head}\n[... omitted ${omitted} chars from oversized tool output ...]\n${tail}`;
}

/**
 * Removes host compaction summaries, system prompts, and recursive ask_context calls.
 */
export function filterHistoryEntries(entries: readonly HistoryEntry[]): HistoryEntry[] {
  const filtered: HistoryEntry[] = [];
  for (const entry of entries) {
    if (entry.isCompaction) continue;
    if (entry.role === 'system') continue;
    if (entry.toolName === TOOL_NAME) continue;

    const hasText = typeof entry.content === 'string' && entry.content.trim().length > 0;
    const hasAttachments = Array.isArray(entry.attachments) && entry.attachments.length > 0;
    if (!hasText && !hasAttachments) continue;

    // Skip recursive ask_context responses even if the host lost toolName metadata
    if (entry.role === 'tool' && entry.content.includes('[ask_context:')) continue;

    filtered.push(entry);
  }
  return filtered;
}

/**
 * Serializes a single filtered entry into a strictly deterministic, append-only block.
 * Does NOT include wall-clock "now" or total entry counts so earlier bytes never mutate.
 */
export function serializeEntry(
  entry: HistoryEntry,
  ordinal1Based: number,
  options: Pick<SerializeOptions, 'maxToolOutputChars' | 'redactSecrets'>,
): SerializedBlock {
  const anchor = formatAnchor(ordinal1Based);
  const roleTag =
    entry.role === 'tool' && entry.toolName
      ? `TOOL:${entry.toolName}`
      : entry.role.toUpperCase();

  let bodyText = entry.content ?? '';
  if (entry.role === 'tool') {
    bodyText = truncateToolContent(bodyText, options.maxToolOutputChars);
  }
  if (options.redactSecrets && bodyText) {
    bodyText = redactSecrets(bodyText);
  }

  const parts: string[] = [];
  if (bodyText.trim().length > 0) {
    parts.push(bodyText.trimEnd());
  }
  if (entry.attachments && entry.attachments.length > 0) {
    for (const att of entry.attachments) {
      parts.push(formatAttachmentPlaceholder(att));
    }
  }

  const text = `[${anchor} | ${roleTag}]\n${parts.join('\n')}\n\n`;
  return {
    anchor,
    index: ordinal1Based - 1,
    text,
    estimatedTokens: estimateTokens(text),
  };
}

/**
 * Produces a byte-stable serialized transcript.
 *
 * Invariant: for any fixed options (with floorIndex=0 and no ceilIndex),
 * `serializeTranscript(entries.slice(0, k)).body` is a STRICT BYTE PREFIX of
 * `serializeTranscript(entries.slice(0, k + n)).body`.
 */
export function serializeTranscript(
  entries: readonly HistoryEntry[],
  options: SerializeOptions,
): SerializedTranscript {
  const filtered = filterHistoryEntries(entries);
  const start = Math.max(0, Math.min(options.floorIndex ?? 0, filtered.length));
  const end =
    options.ceilIndex !== undefined
      ? Math.max(start, Math.min(options.ceilIndex, filtered.length))
      : filtered.length;

  const blocks: SerializedBlock[] = [];
  const chunks: string[] = [];
  let estimatedTokensTotal = 0;

  for (let i = start; i < end; i++) {
    const entry = filtered[i];
    if (!entry) continue;
    const block = serializeEntry(entry, i + 1, options);
    blocks.push(block);
    chunks.push(block.text);
    estimatedTokensTotal += block.estimatedTokens;
  }

  return {
    body: chunks.join(''),
    blocks,
    totalFilteredEntries: filtered.length,
    entriesIncluded: blocks.length,
    entriesSkippedByFloor: start,
    estimatedTokens: estimatedTokensTotal,
  };
}

/**
 * Computes a coarse new floor index that drops at least `tokensToDrop` tokens from the front
 * so that overflow recovery does not thrash the prefix cache on every subsequent turn.
 */
export function computeNextCoarseFloor(
  entries: readonly HistoryEntry[],
  currentFloor: number,
  tokensToDrop: number,
  options: Pick<SerializeOptions, 'maxToolOutputChars' | 'redactSecrets'>,
): number {
  const filtered = filterHistoryEntries(entries);
  if (currentFloor >= filtered.length - 1) return currentFloor;

  let dropped = 0;
  let idx = currentFloor;
  // Always keep at least the latest 2 messages
  const maxFloor = Math.max(currentFloor, filtered.length - 2);

  while (idx < maxFloor && dropped < tokensToDrop) {
    const entry = filtered[idx];
    if (!entry) break;
    const block = serializeEntry(entry, idx + 1, options);
    dropped += block.estimatedTokens;
    idx++;
  }

  return idx;
}

/**
 * Formats the final user query message placed AFTER the frozen transcript prefix.
 */
export function buildQueryMessage(params: AskContextParams): string {
  const lines: string[] = [`Question: ${params.question.trim()}`];
  if (params.focus && params.focus.trim()) {
    lines.push(`Focus / clues: ${params.focus.trim()}`);
  }
  if (params.need_verbatim) {
    lines.push(
      'Requirement: Include exact verbatim quotes / snippets from the original messages.',
    );
  }
  return lines.join('\n');
}
