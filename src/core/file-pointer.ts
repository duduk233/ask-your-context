import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface FilePointerOptions {
  inlineLimitChars: number;
  allowFilePointer: boolean;
  sessionKey?: string;
  tempDir?: string;
}

export interface FilePointerResult {
  body: string;
  filePointerPath?: string;
}

function sanitizeSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'session';
}

/**
 * Splits oversized responses into a concise inline preview + a temp file pointer
 * (inspired by billion-context's >10K file-pointer pattern) so verbatim recalls
 * never blow up the primary model's compact context window.
 */
export function applyFilePointerPolicy(
  rawAnswer: string,
  options: FilePointerOptions,
): FilePointerResult {
  const limit = Math.max(500, options.inlineLimitChars);
  if (rawAnswer.length <= limit) {
    return { body: rawAnswer };
  }

  if (!options.allowFilePointer) {
    const trimmed = rawAnswer.slice(0, limit - 220).trimEnd();
    return {
      body:
        `${trimmed}\n\n` +
        `[Response truncated at ${limit} chars because file pointers are disabled in this client. ` +
        `Ask a narrower follow-up question targeting specific [mXXXX] anchors to retrieve the remaining details.]`,
    };
  }

  const baseDir = path.join(options.tempDir ?? os.tmpdir(), 'ask-your-context');
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });

  const digest = crypto.createHash('sha256').update(rawAnswer).digest('hex').slice(0, 10);
  const keyPart = sanitizeSegment(options.sessionKey ?? 'session');
  const filePath = path.join(baseDir, `${keyPart}-${digest}.md`);
  fs.writeFileSync(filePath, rawAnswer, { encoding: 'utf8', mode: 0o600 });

  const previewChars = Math.min(2_400, Math.floor(limit * 0.4));
  const preview = rawAnswer.slice(0, previewChars).trimEnd();

  const body =
    `${preview}\n\n` +
    `---\n` +
    `[Full answer (${rawAnswer.length} chars) saved to: ${filePath}]\n` +
    `Note: Only a preview is inlined above to protect your active context budget. ` +
    `Use your file read/grep tools on the saved file ONLY if you need exact lines beyond the preview.`;

  return { body, filePointerPath: filePath };
}
