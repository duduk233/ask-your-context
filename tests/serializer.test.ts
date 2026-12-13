import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactSecrets } from '../src/core/redact.js';
import {
  computeNextCoarseFloor,
  filterHistoryEntries,
  formatAttachmentPlaceholder,
  serializeTranscript,
  truncateToolContent,
} from '../src/core/serializer.js';
import type { HistoryEntry } from '../src/core/types.js';

describe('serializer & prefix-cache invariants', () => {
  const sampleEntries: HistoryEntry[] = [
    { id: '1', role: 'system', content: 'Host system prompt should be skipped' },
    { id: '2', role: 'user', content: 'We must use header X-Custom-Auth and port 8443.' },
    { id: '3', role: 'assistant', content: 'Got it, using X-Custom-Auth on port 8443.' },
    {
      id: '4',
      role: 'user',
      content: 'Here is the architecture diagram.',
      attachments: [
        {
          kind: 'image',
          mimeType: 'image/png',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ',
          byteLength: 2048,
        },
      ],
    },
    { id: '5', role: 'assistant', content: 'Compacted summary block', isCompaction: true },
    { id: '6', role: 'tool', toolName: 'ask_context', content: 'Recursive recall output' },
    { id: '7', role: 'tool', toolName: 'bash', content: 'A'.repeat(200) },
    { id: '8', role: 'user', content: 'Wait, why did you forget X-Custom-Auth?' },
    { id: '9', role: 'assistant', content: 'Let me check the uncompressed history.' },
  ];

  it('enforces strict byte-prefix stability as new turns are appended', () => {
    const opts = { maxToolOutputChars: 120, redactSecrets: true };
    const first = serializeTranscript(sampleEntries.slice(0, 4), opts);
    const second = serializeTranscript(sampleEntries.slice(0, 7), opts);
    const third = serializeTranscript(sampleEntries, opts);

    assert.ok(second.body.startsWith(first.body), 'turns 0..7 must keep turns 0..4 as exact byte prefix');
    assert.ok(third.body.startsWith(second.body), 'full history must keep turns 0..7 as exact byte prefix');
    assert.equal(
      Buffer.from(third.body, 'utf8').subarray(0, Buffer.byteLength(first.body, 'utf8')).toString('utf8'),
      first.body,
    );
  });

  it('filters out system prompts, compaction summaries, and recursive ask_context tool entries', () => {
    const filtered = filterHistoryEntries(sampleEntries);
    assert.equal(filtered.length, 6);
    assert.ok(filtered.every((e) => !e.isCompaction));
    assert.ok(filtered.every((e) => e.role !== 'system'));
    assert.ok(filtered.every((e) => e.toolName !== 'ask_context'));
  });

  it('produces deterministic SHA-256 media placeholders', () => {
    const att = {
      kind: 'image',
      mimeType: 'image/png',
      data: 'base64-payload-xyz',
      byteLength: 4096,
    };
    const p1 = formatAttachmentPlaceholder(att);
    const p2 = formatAttachmentPlaceholder(att);
    assert.equal(p1, p2);
    assert.match(p1, /^\[attachment: image\/png sha256:[0-9a-f]{12} 4KB\]$/);
  });

  it('truncates oversized tool outputs deterministically while preserving user/assistant verbatim', () => {
    const longTool = 'HEAD-' + 'x'.repeat(2000) + '-TAIL';
    const truncated = truncateToolContent(longTool, 100);
    assert.ok(truncated.startsWith('HEAD-'));
    assert.ok(truncated.endsWith('-TAIL'));
    assert.match(truncated, /omitted \d+ chars/);
    assert.equal(truncated, truncateToolContent(longTool, 100));

    const longUser = 'U'.repeat(500);
    const ser = serializeTranscript(
      [
        { id: 'u1', role: 'user', content: longUser },
        { id: 't1', role: 'tool', toolName: 'bash', content: longTool },
      ],
      { maxToolOutputChars: 100, redactSecrets: false },
    );
    assert.ok(ser.body.includes(longUser), 'user text must never be truncated');
    assert.ok(ser.body.includes('omitted'), 'tool output over limit must be truncated');
  });

  it('redacts common secrets deterministically', () => {
    const input = [
      'key=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
      'token=ghp_1234567890abcdefghijklmnop',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const r1 = redactSecrets(input);
    const r2 = redactSecrets(input);
    assert.equal(r1, r2);
    assert.ok(!r1.includes('sk-proj-'));
    assert.ok(!r1.includes('eyJhbGci'));
    assert.ok(!r1.includes('ghp_'));
    assert.ok(!r1.includes('MIIEowIBAAKCAQEA'));
    assert.ok(r1.includes('[REDACTED:API_KEY]'));
    assert.ok(r1.includes('[REDACTED:BEARER_TOKEN]'));
    assert.ok(r1.includes('[REDACTED:GITHUB_TOKEN]'));
    assert.ok(r1.includes('[REDACTED:PRIVATE_KEY]'));
  });

  it('advances floor in coarse token steps while preserving original anchor IDs', () => {
    const entries: HistoryEntry[] = Array.from({ length: 20 }, (_, i) => ({
      id: `e${i + 1}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Turn ${i + 1}: ` + 'word '.repeat(60),
    }));

    const opts = { maxToolOutputChars: 8000, redactSecrets: false };
    const nextFloor = computeNextCoarseFloor(entries, 0, 500, opts);
    assert.ok(nextFloor > 0 && nextFloor < entries.length - 1);

    const sliced = serializeTranscript(entries, { ...opts, floorIndex: nextFloor });
    const expectedFirstAnchor = `m${String(nextFloor + 1).padStart(4, '0')}`;
    assert.equal(sliced.blocks[0]?.anchor, expectedFirstAnchor);
    assert.equal(sliced.entriesSkippedByFloor, nextFloor);
  });
});
