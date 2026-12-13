/**
 * Deterministic secret redaction applied before history leaves the local host.
 * Because replacement strings are deterministic, prefix caching remains byte-stable.
 */
const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED:PRIVATE_KEY]',
  },
  {
    pattern: /\b(sk-(?:proj-|ant-[a-z0-9-]+-)?[A-Za-z0-9_-]{20,})\b/g,
    replacement: '[REDACTED:API_KEY]',
  },
  {
    pattern: /\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    pattern: /\b(AIza[0-9A-Za-z_-]{30,})\b/g,
    replacement: '[REDACTED:GOOGLE_API_KEY]',
  },
  {
    pattern: /\b(AKIA[0-9A-Z]{16})\b/g,
    replacement: '[REDACTED:AWS_ACCESS_KEY]',
  },
  {
    pattern: /\b(xox[baprs]-[0-9A-Za-z-]{16,})\b/g,
    replacement: '[REDACTED:SLACK_TOKEN]',
  },
  {
    pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi,
    replacement: '$1[REDACTED:BEARER_TOKEN]',
  },
  {
    pattern:
      /(\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token)\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{16,}(["']?)/gi,
    replacement: '$1[REDACTED:SECRET]$2',
  },
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}
