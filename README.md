<h1 align="center">Ask Your Context</h1>

<p align="center">
  <strong>Give your AI assistant a cheap 1M-token memory recall tool — so it never forgets what you told it before auto-compaction.</strong>
</p>

<p align="center">
  <a href="./README.zh.md">简体中文</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#client-setup">Client Setup</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="./docs/design.md">Architecture</a>
</p>

<p align="center">
  <a href="https://github.com/duduk233/ask-your-context/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/duduk233/ask-your-context/actions/workflows/ci.yml/badge.svg" /></a>
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-blue.svg" />
  <img alt="Node.js 20+" src="https://img.shields.io/badge/node-20%2B-brightgreen.svg" />
  <img alt="Zero Runtime Dependencies" src="https://img.shields.io/badge/dependencies-0-success.svg" />
</p>

---

## Why Ask Your Context?

Frontier models like GPT and Claude are fast and economical when your active session stays compact (for example under a 300k context pricing tier). To stay within budget, AI coding agents rely on **auto-compaction** — summarizing older turns.

Compaction inevitably drops exact requirements, field names, config values, constraints, and earlier design decisions. Eventually you hit:

> *"I already told you the auth header name and retry backoff 40 turns ago — why did you forget?"*

**Ask Your Context** solves this without disabling auto-compaction and without running a heavy HTTP/MITM proxy:

- Your **primary model** stays lean and cheap (<300k context).
- Whenever you reference earlier details — or the model suspects something was compacted away — it calls a single read-only tool: **`ask_context`**.
- Under the hood, `ask_context` reads the **full, uncompressed conversation history** and queries a cheap long-context model (default: **DeepSeek 1M** with disk-based **Prefix Caching**).
- Only a concise, grounded answer with `[mXXXX]` message citations is returned to your primary model.

```text
User: "Why did you forget the billing header name I gave you earlier?"
   │
   ▼
Primary Model (GPT / Claude, compact <300k window)
   │  calls ask_context(question="What billing header name did the user specify?")
   ▼
ask-your-context (read-only, zero proxy, zero MITM)
   │  reads full pre-compaction session log
   │  serializes with byte-stable append-only prefix (high Prefix Cache hit rate)
   ▼
Long-Context Model (DeepSeek 1M, or any OpenAI-compatible model)
   │  returns concise grounded answer + [m0014] verbatim quote
   ▼
Primary Model answers accurately — without blowing up its active context window.
```

---

## Key Highlights

- **One Package, Four Native Integrations** — zero runtime dependencies, instant startup:
  - **DeepSeek Harness (`dsh` v0.3.0+)**: Native Cordis 4.x plugin (`dsh.bundle.patch.yml`), reads `exec.agent.session.readEvents(0)` directly and skips compaction replacement nodes.
  - **OpenCode**: Native plugin (`ask-your-context/opencode`), uses SDK `client.session.messages` with read-only SQLite fallback (`opencode.db`).
  - **Pi (`pi-coding-agent`)**: Native extension (`pi.extensions`), reads the active pre-compaction tree via `ctx.sessionManager.getBranch()`, plus a `/ask-context` slash command.
  - **MCP (`ask-ctx-mcp`)**: Zero-dependency stdio MCP server for **Claude Code, Codex CLI, Cursor, Cherry Studio**, and any other MCP client (includes `.claude-plugin` Marketplace manifest and a `SessionStart` hook).
- **Built for Prefix Caching**:
  - 100% static system prompt + permanent `[m0001]` anchors + append-only serialization so repeat calls hit 90%+ server-side Prefix Cache.
  - Deterministic SHA-256 placeholders for images/attachments from turn 1 (`[attachment: image/png sha256:...]`).
  - Deterministic head/tail truncation for oversized tool logs while preserving **100% of user and assistant turns verbatim**.
- **Protects Your Primary Model's Context Window**:
  - Answers up to 8,000 characters return inline.
  - Oversized verbatim recalls automatically spill to a private temporary file (`0o600`) and return a concise preview + file pointer (disable via `ASK_CONTEXT_ALLOW_FILE_POINTER=false` for chat-only MCP clients without file-reading tools).
- **Privacy by Default**:
  - Deterministic local secret redaction (`redactSecrets: true`) strips common API keys, Bearer tokens, and PEM private keys before history leaves your machine.
  - Strictly read-only, on-demand execution — no background daemon, no MITM proxy.

---

## Quick Start

### 1. Set Your Long-Context API Key

```bash
# Recommended (works for both CLI tools and macOS Desktop GUI apps, writes 0600 config):
npx -p ask-your-context ask-ctx init --api-key "sk-..."

# Or export in your shell:
export DEEPSEEK_API_KEY="sk-..."
```

Or edit `~/.config/ask-your-context/config.json` directly:

```json
{
  "apiKey": "sk-...",
  "baseUrl": "https://api.deepseek.com/v1",
  "model": "deepseek-chat"
}
```

> Any OpenAI-compatible long-context endpoint works (DeepSeek, Gemini OpenAI-compat, Qwen, self-hosted vLLM, etc.).

### 2. Install into Your Client

<a id="client-setup"></a>

#### DeepSeek Harness (`dsh` v0.3.0+)

- **Install into a profile (recommended):**
  ```bash
  # From npm
  dsh plugin --profile web add ask-your-context

  # Or from a local clone
  git clone https://github.com/duduk233/ask-your-context.git
  cd ask-your-context && npm install && npm run build
  node ./dist/bin/cli.js install dsh --local --profile web
  ```
- **Zero-install quick try (`--patch`):**
  ```bash
  dsh web --patch /path/to/ask-your-context/dsh.bundle.patch.yml
  ```
  *(On macOS Desktop v0.3.0, the CLI is at `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`. If installing into `--profile desktop`, quit the Desktop app first.)*

#### OpenCode

```bash
# Native one-line install (OpenCode loads the package root directly — no shim needed)
opencode plugin ask-your-context

# Or add to ~/.config/opencode/opencode.json:
# { "plugin": ["ask-your-context"] }

# Local clone:
node ./dist/bin/cli.js install opencode --local
```

#### Pi Coding Agent (`pi`)

```bash
# Native Pi extension (auto-discovered via package.json -> pi.extensions)
pi install npm:ask-your-context

# Or from a local clone:
pi install /path/to/ask-your-context
```

In Pi, you also get a `/ask-context <question>` slash command to query your full session history manually.

#### Claude Code (MCP + `SessionStart` Hook)

- **Via Claude Code Plugin Marketplace:**
  ```text
  /plugin marketplace add duduk233/ask-your-context
  /plugin install ask-your-context@ask-your-context
  ```
- **Or via `ask-ctx` CLI:**
  ```bash
  npx -p ask-your-context ask-ctx install claude
  # Local clone:
  node ./dist/bin/cli.js install claude --local
  ```
  This registers the `ask-context` stdio MCP server **and** installs a tiny `SessionStart` hook so multi-window sessions always resolve the exact active transcript.

#### Codex CLI (MCP)

```bash
codex mcp add ask-context -- npx -y -p ask-your-context ask-ctx-mcp
# Or via helper:
node ./dist/bin/cli.js install codex --local
```

#### Cursor / Cherry Studio / Other MCP Clients

Add to your client's MCP configuration:

```json
{
  "mcpServers": {
    "ask-context": {
      "command": "npx",
      "args": ["-y", "-p", "ask-your-context", "ask-ctx-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "sk-...",
        "ASK_CONTEXT_ALLOW_FILE_POINTER": "false"
      }
    }
  }
}
```

> Tip: For chat-only MCP clients without local file-reading tools, keep `"ASK_CONTEXT_ALLOW_FILE_POINTER": "false"` so answers are always returned inline. For non-auto-discovered clients, you can also point to any transcript file via `ASK_CONTEXT_TRANSCRIPT_PATH`.

---

## Verify & Test Locally

```bash
# Run diagnostics (runtime, API key, connectivity, transcript discovery, duplicate guard)
node ./dist/bin/cli.js doctor --ping

# Query any local transcript (.jsonl / .json / .md) from the terminal
node ./dist/bin/cli.js ask \
  --file /path/to/session.jsonl \
  "What constraints did I specify earlier?"
```

Example tool response returned to your primary model:

```text
In [m0014], you specified:
- Auth header name: `X-Ledger-Sig-v2`
- Retry backoff: `450ms`
In [m0052], you kept the header unchanged and increased max retries from 3 to 5.

[ask_context: 142 msgs (168.4k tok) | cache 94% | 1.7s]
```

---

## Configuration

Precedence: **Host plugin config** > **Environment variables** > **`~/.config/ask-your-context/config.json`** > **Defaults**.

| Env Variable / JSON Key | Default | Description |
| :--- | :--- | :--- |
| `ASK_CONTEXT_API_KEY` / `DEEPSEEK_API_KEY`<br>`apiKey` | `""` | API key for the long-context model |
| `ASK_CONTEXT_BASE_URL`<br>`baseUrl` | DeepSeek v1 URL | OpenAI-compatible base URL (`https://api.deepseek.com/v1`) |
| `ASK_CONTEXT_MODEL`<br>`model` | `deepseek-chat` | Model ID used for history retrieval |
| `ASK_CONTEXT_TIMEOUT_MS`<br>`timeoutMs` | `60000` | Request timeout in milliseconds |
| `ASK_CONTEXT_MAX_TOOL_CHARS`<br>`maxToolOutputChars` | `8000` | Head+tail cap for oversized tool logs (user/assistant turns stay verbatim) |
| `ASK_CONTEXT_INLINE_LIMIT`<br>`inlineLimitChars` | `8000` | Answers larger than this spill to a temp file pointer |
| `ASK_CONTEXT_ALLOW_FILE_POINTER`<br>`allowFilePointer` | `true` | Set `false` for chat-only MCP clients without file-read tools |
| `ASK_CONTEXT_REDACT_SECRETS`<br>`redactSecrets` | `true` | Deterministically redact common API keys, Bearer tokens, and private keys |
| `ASK_CONTEXT_SOFT_BUDGET`<br>`softContextTokenBudget` | `900000` | Soft token budget before advancing a sticky coarse floor |
| `ASK_CONTEXT_SHOW_TELEMETRY`<br>`showTelemetryFooter` | `true` | Append compact token/cache/latency summary line |
| `ASK_CONTEXT_TRANSCRIPT_PATH` | — | Explicit transcript path override for MCP mode |

---

## Development

```bash
git clone https://github.com/duduk233/ask-your-context.git
cd ask-your-context
npm install
npm run typecheck
npm test
```

See [docs/design.md](./docs/design.md) for architecture details and [CONTRIBUTING.md](./CONTRIBUTING.md) for contribution guidelines.

## License

[MIT](./LICENSE)
