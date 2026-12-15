# Ask Your Context — Architecture & Design

## 1. Motivation

Frontier models (e.g., GPT / Claude) are cost-effective below pricing-tier thresholds (such as 300k context) and rely on client-side auto-compaction to stay small. Compaction inevitably drops verbatim phrasing, earlier constraints, config values, and side decisions—triggering the classic *"I already told you this earlier, why did you forget?"* failure mode.

**Ask Your Context** gives the primary model a single read-only tool, `ask_context`, backed by a cheap long-context model (default: **DeepSeek 1M** with disk-based prefix caching). The primary model keeps its compact window (<300k), while `ask_context` reads the **full, uncompressed conversation history** out-of-band and returns concise, anchored answers.

## 2. Core Design Principles

1. **Read-Only Out-of-Band Recall (No Proxy / No MITM)**  
   Unlike context-rewriting proxies (e.g., `billion-context`), we never intercept or mutate outbound LLM traffic, and we never disable the host client's auto-compaction.
2. **Single npm Package, Subpath Exports (SSOT)**  
   All four distribution targets ship from one package (`ask-your-context`) with isolated entry points to prevent version skew and entry collisions:
   - `./core` — single source of truth for tool schema, system prompt, deterministic serialization, cache telemetry, and overflow recovery
   - `./dsh` — DeepSeek Harness (Cordis) native plugin (`dsh.bundle.patch.yml`)
   - `./opencode` — OpenCode native plugin (`client.session.messages` + `opencode.db` SQLite fallback)
   - `./pi` — Pi Coding Agent native extension (`pi.extensions` + `ctx.sessionManager.getBranch()`)
   - `./mcp` / `ask-ctx-mcp` — Zero-dependency stdio MCP server for Claude Code, Codex CLI, Cursor, Cherry Studio, etc.
   - `ask-ctx` — Unified installer (`install <client>`), diagnostics (`doctor`), and local replay (`ask`)
3. **Byte-Stable Prefix Caching Invariant**  
   DeepSeek's context cache matches prefixes deterministically. We enforce:
   - 100% static system prompt (no timestamps, counters, or UUIDs)
   - Append-only history serialization with permanent `[m0001]` anchors
   - Deterministic media/attachment SHA-256 placeholders from turn 1 (`[attachment: image/png sha256:...]`)
   - Deterministic head/tail truncation for oversized tool outputs
   - Filtering of host compaction summaries and recursive `ask_context` calls
   - Unit-tested invariant: `serialize(entries[0..k])` is always a strict byte prefix of `serialize(entries[0..k+n])`
4. **Adaptive Overflow Recovery Without Cache Thrashing**  
   If an extreme session (>1M tokens) triggers upstream context-length overflow, we parse actual/limit token counts from the error and advance a sticky session floor in coarse blocks (e.g. ~200k tokens) rather than sliding per turn—preserving prefix cache stability on all subsequent queries.
5. **Inline vs. File Pointer Response Split**  
   Answers $\le 8,000$ chars return inline. Oversized verbatim excerpts spill to `os.tmpdir()` and return a concise preview + file pointer (configurable off via `allowFilePointer: false` for chat-only MCP clients without file-reading tools).

## 3. Distribution Matrix

| Target | Entry Point | History Source |
| :--- | :--- | :--- |
| **Pi** | `package.json -> pi.extensions` (`./dist/adapters/pi.js`) | `ctx.sessionManager.getBranch()` (exact active branch, pre-compaction) |
| **OpenCode** | Package root `.` (`dist/index.js`) & `ask-your-context/opencode` | `client.session.messages` with read-only fallback to `~/.local/share/opencode/opencode.db` |
| **DeepSeek Harness** | `dsh.bundle.patch.yml` -> `ask-your-context/dsh` | `exec.agent.session.readEvents(0)` (v0.3.0 append-only `SessionEvent[]`, skipping `surfaceOp.op === 'replace'` compaction nodes) with `sessionQuery` fallback |
| **MCP (Claude Code / Codex / others)** | `ask-ctx-mcp` (stdio JSON-RPC 2.0) | 3-tier Session Resolver: explicit env / Claude `SessionStart` hook pointer → cwd auto-discovery → multi-window `recent_hint` disambiguation |
