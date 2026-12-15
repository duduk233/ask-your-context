# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-14

### Added
- **Core Recall Engine (`@ask-your-context/core` / `ask-your-context/core`)**:
  - Single model-facing tool (`ask_context`) backed by any OpenAI-compatible long-context model (default: DeepSeek 1M).
  - Byte-stable append-only transcript serialization with permanent `[mXXXX]` anchors to maximize server-side Prefix Cache hit rates.
  - Deterministic SHA-256 placeholders for images/documents and deterministic head/tail truncation for oversized tool outputs (preserving user & assistant turns verbatim).
  - Built-in deterministic secret redaction (`redactSecrets`, enabled by default).
  - Inline vs. temporary File Pointer response splitting (`inlineLimitChars: 8000`) to protect the primary model's compact context window.
  - Sticky coarse-block floor overflow self-healing (`ContextOverflowError` parsing + `scope: "early"` historical inspection).
- **Native Adapters (Single Package, Zero Runtime Dependencies)**:
  - **DeepSeek Harness (`ask-your-context/dsh`)**: Cordis 4.x / v0.3.0+ native plugin (`dsh.bundle.patch.yml`), reading full append-only `SessionEvent[]` via `exec.agent.session.readEvents(0)` and filtering `surfaceOp.op === 'replace'` compaction nodes.
  - **OpenCode (`ask-your-context` root & `ask-your-context/opencode`)**: Native plugin (`opencode plugin ask-your-context` / `"plugin": ["ask-your-context"]`) using host `@opencode-ai/plugin` + SDK `client.session.messages` with read-only SQLite fallback (`opencode.db`).
  - **Pi Coding Agent (`ask-your-context/pi`)**: Native extension (`package.json -> pi.extensions`) reading `ctx.sessionManager.getBranch()` plus `/ask-context` slash command.
  - **MCP (`ask-ctx-mcp`)**: Zero-dependency stdio JSON-RPC 2.0 MCP server with 3-tier session resolution (explicit path / Claude `SessionStart` hook pointer → Claude Code / Codex / OpenCode auto-discovery → multi-window `recent_hint` disambiguation) and `.claude-plugin` Marketplace manifest.
- **Resilience & Unified CLI (`ask-ctx`)**:
  - Automatic exponential-backoff retries on transient HTTP `429 / 5xx` errors (respecting `Retry-After` and `AbortSignal`).
  - `ask-ctx init [--api-key <key>] [--base-url <url>] [--model <model>]` writes `0600` config for both CLI and Desktop GUI apps.
  - `ask-ctx install <dsh|opencode|pi|claude|codex>` (supports `--local`, `--dry-run`, `--profile`)
  - `ask-ctx doctor [--ping]` (runtime, API key, transcript discovery, duplicate native+MCP guard)
  - `ask-ctx ask --file <path> "<question>"` local transcript replay
