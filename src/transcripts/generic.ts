import fs from 'node:fs';
import type { HistoryEntry, HistoryRole } from '../core/types.js';
import { parseClaudeJsonl } from './claude.js';
import { parseCodexJsonl } from './codex.js';

function normalizeGenericRole(raw: unknown): HistoryRole {
  const r = String(raw ?? '').toLowerCase();
  if (r === 'user' || r === 'human') return 'user';
  if (r === 'tool' || r === 'toolresult' || r === 'tool_result' || r === 'function') return 'tool';
  if (r === 'system' || r === 'developer') return 'system';
  return 'assistant';
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          if (typeof obj['text'] === 'string') return obj['text'];
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Auto-detects and parses Claude JSONL, Codex rollout JSONL, generic JSONL,
 * OpenAI/Anthropic JSON message arrays, or plain text/Markdown files.
 */
export function parseAnyTranscriptText(raw: string): HistoryEntry[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  // 1. JSON array or { messages: [...] }
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed) as unknown[];
      if (Array.isArray(arr)) {
        return arr
          .map((item, idx): HistoryEntry | null => {
            if (!item || typeof item !== 'object') return null;
            const obj = item as Record<string, unknown>;
            const text = extractText(obj['content'] ?? obj['text']);
            if (!text.trim()) return null;
            return {
              id: String(obj['id'] ?? `json-${idx + 1}`),
              role: normalizeGenericRole(obj['role']),
              content: text,
              toolName: typeof obj['toolName'] === 'string' ? obj['toolName'] : typeof obj['name'] === 'string' ? obj['name'] : undefined,
              isCompaction: obj['isCompaction'] === true,
            };
          })
          .filter((x): x is HistoryEntry => x !== null);
      }
    } catch {
      // fall through
    }
  }

  // 2. JSONL detection (Claude Code / Codex / generic)
  const firstLine = trimmed.split('\n')[0]?.trim() ?? '';
  if (firstLine.startsWith('{')) {
    // Check for Codex rollout markers
    if (
      trimmed.includes('"type":"session_meta"') ||
      trimmed.includes('"type": "session_meta"') ||
      trimmed.includes('"type":"response_item"') ||
      trimmed.includes('"type": "response_item"')
    ) {
      const codex = parseCodexJsonl(trimmed);
      if (codex.length > 0) return codex;
    }

    // Check for Claude Code JSONL markers
    if (
      trimmed.includes('"parentUuid"') ||
      trimmed.includes('"isSidechain"') ||
      trimmed.includes('"message":{"role"') ||
      trimmed.includes('"message": {"role"')
    ) {
      const claude = parseClaudeJsonl(trimmed);
      if (claude.length > 0) return claude;
    }

    // Generic line-by-line JSONL ({ role, content } or { message: { role, content } })
    const generic: HistoryEntry[] = [];
    const lines = trimmed.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const target =
          obj['message'] && typeof obj['message'] === 'object'
            ? (obj['message'] as Record<string, unknown>)
            : obj;
        const text = extractText(target['content'] ?? target['text']);
        if (!text.trim()) continue;
        generic.push({
          id: String(obj['id'] ?? obj['uuid'] ?? `jsonl-${i + 1}`),
          role: normalizeGenericRole(target['role'] ?? obj['role'] ?? obj['type']),
          content: text,
          toolName:
            typeof target['toolName'] === 'string'
              ? target['toolName']
              : typeof obj['toolName'] === 'string'
                ? obj['toolName']
                : undefined,
          isCompaction: obj['isCompaction'] === true || obj['type'] === 'compaction',
        });
      } catch {
        // ignore non-JSON line
      }
    }
    if (generic.length > 0) return generic;
  }

  // 3. Single JSON object with messages[]
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (Array.isArray(obj['messages'])) {
        return parseAnyTranscriptText(JSON.stringify(obj['messages']));
      }
    } catch {
      // fall through to plain text
    }
  }

  // 4. Plain text / Markdown fallback
  return [
    {
      id: 'text-1',
      role: 'user',
      content: trimmed,
    },
  ];
}

export function readAnyTranscriptFile(filePath: string): HistoryEntry[] {
  return parseAnyTranscriptText(fs.readFileSync(filePath, 'utf8'));
}
