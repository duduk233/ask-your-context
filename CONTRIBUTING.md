# Contributing to Ask Your Context

Thank you for considering contributing to `ask-your-context`!

## Guiding Principles

- **Zero runtime dependencies**: Keep `package.json -> "dependencies"` empty so cold startup (`ask-ctx-mcp`, Cordis/OpenCode/Pi loads) remains instant and portable.
- **Read-only out-of-band recall**: Never intercept, rewrite, or proxy the primary model's traffic, and never disable host auto-compaction.
- **Prefix-cache byte stability is a hard invariant**: Any change to `src/core/serializer.ts` or `src/core/tool-spec.ts` must preserve the property that `serializeTranscript(entries.slice(0, k)).body` is a strict byte prefix of `serializeTranscript(entries.slice(0, k + n)).body`.

## Development Setup

Requirements: Node.js `>= 20.0.0` (Node 24+ recommended for built-in `node:sqlite`).

```bash
git clone https://github.com/duduk233/ask-your-context.git
cd ask-your-context
npm install
npm run typecheck
npm test
```

## Project Layout

- `src/core/` — Single source of truth for tool schema, system prompt, deterministic serialization, redaction, file pointers, DeepSeek client, and engine.
- `src/adapters/` — Thin host adapters for DeepSeek Harness (`dsh.ts`), OpenCode (`opencode.ts`), Pi (`pi.ts`), and MCP (`mcp.ts`).
- `src/transcripts/` — Read-only parsers for Claude Code, Codex CLI, OpenCode SQLite, and generic JSONL/JSON/Markdown + 3-tier session resolver.
- `src/cli/` — Unified `ask-ctx` CLI (`install`, `doctor`, `ask`).
- `tests/` — Built-in `node:test` test suites.

## Submitting Changes

1. Fork the repository and create a feature branch from `main`.
2. Add or update tests covering your change (especially prefix-stability or adapter contract tests).
3. Verify `npm run typecheck`, `npm test`, and `npm pack --dry-run` all succeed cleanly.
4. Open a Pull Request describing the motivation, behavior change, and how you tested it.
