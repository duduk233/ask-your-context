<h1 align="center">Ask Your Context（向上下文提问）</h1>

<p align="center">
  <strong>给你的 AI 助手配一个便宜的 1M 外置海马体 —— 自动压缩后，再也不忘「我之前说过什么」。</strong>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#各客户端接入">各客户端接入</a> ·
  <a href="#配置说明">配置说明</a> ·
  <a href="./docs/design.md">架构设计</a>
</p>

<p align="center">
  <a href="https://github.com/duduk233/ask-your-context/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/duduk233/ask-your-context/actions/workflows/ci.yml/badge.svg" /></a>
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-blue.svg" />
  <img alt="Node.js 20+" src="https://img.shields.io/badge/node-20%2B-brightgreen.svg" />
  <img alt="Zero Runtime Dependencies" src="https://img.shields.io/badge/dependencies-0-success.svg" />
</p>

---

## 解决什么痛点？

GPT、Claude 等旗舰模型在 300k 上下文以内性价比最高（超出往往翻倍计价），所以主流 AI 客户端都会频繁 **自动压缩**（Auto-Compaction）历史对话。

压缩之后，你前面给过的精确字段名、约束条件、配置参数、设计决定往往会被摘要吞掉，然后就出现经典崩溃时刻：

> 「我前面第 15 轮明明跟你说过鉴权头和重试策略，你怎么全忘了？」

**Ask Your Context** 用极轻的方式解决这个问题——**不改请求流、不用代理或 MITM、不关闭客户端自带压缩**：

- **主模型**（GPT / Claude）继续保持轻巧省钱的 `<300k` 上下文窗口；
- 当你追问历史细节，或主模型察觉上下文经过压缩不确定原文时，主动调用唯一工具 **`ask_context`**；
- `ask_context` 旁路只读读取 **未压缩的完整对话记录**，交给便宜的超长上下文模型（默认 **DeepSeek 1M + Prefix Cache**）精准检索；
- 只把精炼的结论 + `[mXXXX]` 原文引用返回给主模型，不撑爆主模型窗口。

```text
用户：「我之前定好的账单鉴权头和重试间隔你怎么忘了？」
   │
   ▼
主模型（GPT / Claude，保持 <300k 省钱窗口）
   │  调用 ask_context(question="用户之前指定的账单鉴权头和重试间隔是什么？")
   ▼
ask-your-context（纯旁路只读 · 零代理 · 零 MITM · 零运行时依赖）
   │  读取未压缩全量会话日志，过滤压缩摘要
   │  按严格 Append-Only 字节稳定格式序列化（稳定命中 Prefix Cache）
   ▼
长上下文模型（DeepSeek 1M 或任意 OpenAI 兼容长上下文接口）
   │  返回带 [m0014] 锚点引用的精炼原文结论
   ▼
主模型精准作答，且不膨胀自身上下文预算。
```

---

## 核心特性

- **单包四端原生分发，零运行时依赖**：
  - **DeepSeek Harness**（`dsh` v0.3.0+）：原生 Cordis 4.x 插件（`dsh.bundle.patch.yml`），直接通过 `exec.agent.session.readEvents(0)` 读全量日志并精准跳过 `surfaceOp.op === 'replace'` 压缩替换节点。
  - **OpenCode**：原生插件（`ask-your-context/opencode`），优先走 SDK `client.session.messages`，自动兜底只读查询本地 `opencode.db`。
  - **Pi**（`pi-coding-agent`）：原生扩展（`pi.extensions`），直接读当前分支全量树 `ctx.sessionManager.getBranch()`，并附带 `/ask-context` 斜杠命令。
  - **MCP**（`ask-ctx-mcp`）：零依赖标准 stdio MCP Server，支持 **Claude Code、Codex CLI、Cursor、Cherry Studio** 等一切 MCP 客户端（内置 `.claude-plugin` Marketplace 清单与 `SessionStart` 指针 Hook）。
- **为 Prefix Cache 深度优化**：
  - 100% 静态系统提示词 + 永久 `[m0001]` 锚点 + 严格只追加序列化（单测锁死字节前缀不变量），连续追问稳定命中 90%+ 缓存。
  - 图片/附件从第 1 次就转为确定性 SHA-256 指纹占位符，绝不中途破坏前缀。
  - 仅对超大工具输出做确定性头尾截断，**用户和助手对话 100% 原文保留**。
  - 极端超 1M 会话自动按粗粒度块向前粘性滑动重试，避免逐轮滑窗导致缓存归零，并支持 `scope="early"` 回查更早历史。
- **防止大段原文反灌撑爆主模型**：
  - 默认 ≤ 8,000 字直接内联返回；
  - 超过阈值自动写入用户私有临时文件（`0o600`），只返回精炼预览 + 文件路径指针（纯聊天 MCP 客户端可设 `ASK_CONTEXT_ALLOW_FILE_POINTER=false` 关闭）。
- **默认开启隐私脱敏**：
  - 本地确定性脱敏（`redactSecrets: true`），自动隐藏常见 API Key、Bearer Token 与 PEM 私钥后再发出。

---

## 快速开始

### 1. 配置长上下文模型 API Key

```bash
# 推荐（以 0600 权限写入配置，CLI 和 macOS 桌面应用如 DSH Desktop / Cherry Studio 均可直接读取）：
npx -p ask-your-context ask-ctx init --api-key "sk-..."

# 或在终端环境变量中设置：
export DEEPSEEK_API_KEY="sk-..."
```

也可直接编辑 `~/.config/ask-your-context/config.json`：

```json
{
  "apiKey": "sk-...",
  "baseUrl": "https://api.deepseek.com/v1",
  "model": "deepseek-chat"
}
```

> 底层使用标准 OpenAI 兼容协议，默认接入 DeepSeek，也可随时切换为任意兼容长上下文模型。

### 2. 各客户端接入

<a id="各客户端接入"></a>

#### DeepSeek Harness (`dsh` v0.3.0+)

- **安装到指定 profile（推荐）：**
  ```bash
  # 从 npm 安装
  dsh plugin --profile web add ask-your-context

  # 或从本仓库本地安装
  git clone https://github.com/duduk233/ask-your-context.git
  cd ask-your-context && npm install && npm run build
  node ./dist/bin/cli.js install dsh --local --profile web
  ```
- **免安装临时加载（零侵入，立即可试）：**
  ```bash
  dsh web --patch /path/to/ask-your-context/dsh.bundle.patch.yml
  ```
  > macOS 桌面版 v0.3.0 的 CLI 路径为 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`。如果要安装到 `--profile desktop`，需先完全退出桌面端再执行。

#### OpenCode

```bash
# 原生一行安装（OpenCode 直接加载包根入口，无需 shim）
opencode plugin ask-your-context

# 或在 ~/.config/opencode/opencode.json 中添加：
# { "plugin": ["ask-your-context"] }

# 本地源码安装：
node ./dist/bin/cli.js install opencode --local
```

#### Pi Coding Agent (`pi`)

```bash
# 原生扩展安装（自动识别 package.json -> pi.extensions）
pi install npm:ask-your-context

# 本地源码安装：
pi install /path/to/ask-your-context
```

在 Pi 中还会额外注册 `/ask-context <问题>` 斜杠命令，支持用户随时手动检索历史。

#### Claude Code（MCP + `SessionStart` Hook）

- **通过 Claude Code 插件市场一键安装：**
  ```text
  /plugin marketplace add duduk233/ask-your-context
  /plugin install ask-your-context@ask-your-context
  ```
- **或用 `ask-ctx` CLI 一键配置：**
  ```bash
  npx -p ask-your-context ask-ctx install claude
  # 本地源码安装：
  node ./dist/bin/cli.js install claude --local
  ```
  会自动同时配好 stdio MCP 服务和轻量 `SessionStart` Hook，即使同目录开多个窗口也能精准定位当前会话。

#### Codex CLI（MCP）

```bash
codex mcp add ask-context -- npx -y -p ask-your-context ask-ctx-mcp
# 或使用安装器：
node ./dist/bin/cli.js install codex --local
```

#### Cursor / Cherry Studio / 其他 MCP 客户端

在客户端的 MCP 配置中加入：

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

> 提示：对于没有本地读文件工具的纯聊天客户端，建议设置 `"ASK_CONTEXT_ALLOW_FILE_POINTER": "false"` 强制内联返回；若客户端不在自动发现列表内，也可以通过环境变量 `ASK_CONTEXT_TRANSCRIPT_PATH` 直接指定会话记录路径。

---

## 自检与本地回放测试

```bash
# 检查运行环境、API Key、连通性、会话探测及重复注册冲突
node ./dist/bin/cli.js doctor --ping

# 直接拿本地真实会话文件（.jsonl / .json / .md）测试检索与缓存命中率
node ./dist/bin/cli.js ask \
  --file /path/to/session.jsonl \
  "我之前对接口规范提过哪些要求？"
```

返回给主模型的示例输出：

```text
在 [m0014] 中，你明确要求：
- 账单鉴权头名称：`X-Ledger-Sig-v2`
- 重试退避间隔：`450ms`
在 [m0052] 中，鉴权头保持不变，最大重试次数从 3 次调整为 5 次。

[ask_context: 142 msgs (168.4k tok) | cache 94% | 1.7s]
```

---

## 配置说明

优先级：**宿主插件配置** > **环境变量** > **`~/.config/ask-your-context/config.json`** > **默认值**。

| 环境变量 / 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ASK_CONTEXT_API_KEY` / `DEEPSEEK_API_KEY`<br>`apiKey` | `""` | 长上下文模型 API Key |
| `ASK_CONTEXT_BASE_URL`<br>`baseUrl` | DeepSeek v1 | OpenAI 兼容 Base URL（默认 `https://api.deepseek.com/v1`） |
| `ASK_CONTEXT_MODEL`<br>`model` | `deepseek-chat` | 用于检索历史的模型名 |
| `ASK_CONTEXT_TIMEOUT_MS`<br>`timeoutMs` | `60000` | 请求超时时间（毫秒） |
| `ASK_CONTEXT_MAX_TOOL_CHARS`<br>`maxToolOutputChars` | `8000` | 单条超大工具输出的头尾截断上限（用户/助手对话不截断） |
| `ASK_CONTEXT_INLINE_LIMIT`<br>`inlineLimitChars` | `8000` | 超过该字数的回答自动落盘并返回文件路径指针 |
| `ASK_CONTEXT_ALLOW_FILE_POINTER`<br>`allowFilePointer` | `true` | 是否允许超大结果落盘指针（纯聊天客户端设为 `false`） |
| `ASK_CONTEXT_REDACT_SECRETS`<br>`redactSecrets` | `true` | 发送前本地确定性脱敏常见密钥与 Token |
| `ASK_CONTEXT_SOFT_BUDGET`<br>`softContextTokenBudget` | `900000` | 触发粘性粗粒度前移的软 token 预算 |
| `ASK_CONTEXT_SHOW_TELEMETRY`<br>`showTelemetryFooter` | `true` | 结果末尾附带缓存命中率与耗时摘要 |
| `ASK_CONTEXT_TRANSCRIPT_PATH` | — | MCP 模式下手动指定会话记录文件路径 |

---

## 本地开发与测试

```bash
git clone https://github.com/duduk233/ask-your-context.git
cd ask-your-context
npm install
npm run typecheck
npm test
```

更多架构细节见 [docs/design.md](./docs/design.md)，欢迎提交 Issue 和 PR（详见 [CONTRIBUTING.md](./CONTRIBUTING.md)）。

## 开源协议

[MIT](./LICENSE)
