/**
 * Root entry point of `ask-your-context`.
 *
 * Intentionally exports ONLY `AskContextPlugin` (default + named, same function reference)
 * so OpenCode's native plugin loader (`opencode plugin ask-your-context` or
 * `"plugin": ["ask-your-context"]`) registers `ask_context` cleanly in one shot.
 *
 * Other distribution targets use dedicated manifest/subpath entries:
 * - DeepSeek Harness: `dsh.bundle.patch.yml` -> `./dist/adapters/dsh.js` (`ask-your-context/dsh`)
 * - Pi Coding Agent:  `package.json -> pi.extensions` -> `./dist/adapters/pi.js` (`ask-your-context/pi`)
 * - MCP & CLI:        `bin` -> `ask-ctx-mcp` / `ask-ctx`
 * - Library API:      `ask-your-context/core` and `ask-your-context/transcripts`
 */
export { AskContextPlugin, default } from './adapters/opencode.js';
