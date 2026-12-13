# Security Policy

## Privacy & Data Flow

`ask-your-context` reads local conversation transcripts **read-only** and sends serialized history to the long-context OpenAI-compatible API endpoint you configure (default: `https://api.deepseek.com/v1`).

Built-in safeguards:
- **Deterministic secret redaction is ON by default** (`redactSecrets: true`): common API keys (`sk-*`, `ghp_*`, `AIza*`, `AKIA*`, Slack tokens), `Bearer` tokens, `password`/`secret` key-value pairs, and PEM private key blocks are replaced with `[REDACTED:...]` before leaving your machine.
- **Local temp files use owner-only permissions (`0o600` / `0o700`)**: both the Claude `SessionStart` pointer file and oversized file-pointer dumps in `os.tmpdir()` restrict filesystem permissions to the current user.
- **No background daemon, no MITM proxy, no telemetry**: the tool runs strictly on demand when invoked.

## Reporting a Vulnerability

If you discover a security issue (for example, a secret redaction bypass, unsafe path handling, or unintended cross-workspace transcript leakage), please open a private security advisory on GitHub or contact the maintainer directly rather than posting exploit details publicly.
