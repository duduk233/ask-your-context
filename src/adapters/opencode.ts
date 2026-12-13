import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AskContextEngine } from '../core/engine.js';
import { TOOL_DESCRIPTION, TOOL_NAME } from '../core/tool-spec.js';
import type { AskContextConfig, AskContextParams, HistoryEntry } from '../core/types.js';
import {
  getDefaultOpenCodeDbPath,
  normalizeOpenCodeMessages,
  readOpenCodeSessionFromDb,
} from '../transcripts/opencode-db.js';

export interface OpenCodeToolContext {
  sessionID: string;
  messageID?: string;
  agent?: string;
  directory?: string;
  worktree?: string;
  abort?: AbortSignal;
}

export interface OpenCodeSdkClient {
  session?: {
    messages?: (args: Record<string, unknown>) => Promise<unknown>;
    context?: (args: Record<string, unknown>) => Promise<unknown>;
  };
}

export interface OpenCodePluginInput {
  client?: OpenCodeSdkClient;
  directory?: string;
  worktree?: string;
}

interface OpenCodeToolHelper {
  (def: {
    description: string;
    args: Record<string, unknown>;
    execute: (args: AskContextParams, context: OpenCodeToolContext) => Promise<string>;
  }): unknown;
  schema: {
    string: () => { describe: (d: string) => unknown; optional: () => { describe: (d: string) => unknown } };
    boolean: () => { optional: () => { describe: (d: string) => unknown } };
    enum: (values: readonly [string, ...string[]]) => { optional: () => { describe: (d: string) => unknown } };
  };
}

function unwrapSdkMessages(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) return raw as Array<Record<string, unknown>>;
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj['data'])) return obj['data'] as Array<Record<string, unknown>>;
    if (Array.isArray(obj['messages'])) return obj['messages'] as Array<Record<string, unknown>>;
  }
  return [];
}

async function loadOpenCodeSessionEntries(
  sessionID: string,
  client?: OpenCodeSdkClient,
  dbPath?: string,
): Promise<HistoryEntry[]> {
  // 1. Try OpenCode SDK client first (supports both v1 path-wrapped and v2 direct signatures).
  if (client?.session?.messages) {
    const attempts: Array<() => Promise<unknown>> = [
      () => client.session!.messages!({ path: { id: sessionID } }),
      () => client.session!.messages!({ sessionID }),
    ];
    for (const attempt of attempts) {
      try {
        const raw = await attempt();
        const items = unwrapSdkMessages(raw);
        if (items.length > 0) {
          const normalized = normalizeOpenCodeMessages(items);
          if (normalized.length > 0) return normalized;
        }
      } catch {
        // try next signature or SQLite fallback
      }
    }
  }

  if (client?.session?.context) {
    try {
      const raw = await client.session.context({ sessionID });
      const items = unwrapSdkMessages(raw);
      if (items.length > 0) {
        const normalized = normalizeOpenCodeMessages(items);
        if (normalized.length > 0) return normalized;
      }
    } catch {
      // fall through to SQLite
    }
  }

  // 2. Fallback: read-only SQLite query directly on opencode.db (full pre-compaction messages + parts).
  return readOpenCodeSessionFromDb(sessionID, dbPath ?? getDefaultOpenCodeDbPath());
}

async function resolveOpenCodeToolHelper(
  explicit?: OpenCodeToolHelper,
  directory?: string,
): Promise<OpenCodeToolHelper | null> {
  if (explicit && typeof explicit === 'function' && explicit.schema) {
    return explicit;
  }

  // 1. Standard ESM resolution (when installed in OpenCode's own node_modules)
  try {
    const modName = '@opencode-ai/plugin';
    const mod = (await import(modName)) as { tool?: OpenCodeToolHelper };
    if (typeof mod.tool === 'function' && mod.tool.schema) {
      return mod.tool;
    }
  } catch {
    // Fall through to OpenCode runtime locations
  }

  // 2. Probe OpenCode's standard plugin/cache/project node_modules (for file:// local loads)
  const xdgConfig = process.env['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config');
  const xdgCache = process.env['XDG_CACHE_HOME'] || path.join(os.homedir(), '.cache');
  const probeBases = [
    directory ? path.join(directory, '.opencode') : null,
    path.join(xdgConfig, 'opencode'),
    path.join(xdgCache, 'opencode'),
  ].filter((p): p is string => Boolean(p));

  for (const base of probeBases) {
    const anchor = path.join(base, 'package.json');
    if (!fs.existsSync(anchor) && !fs.existsSync(path.join(base, 'node_modules'))) continue;
    try {
      const req = createRequire(path.join(base, 'package.json'));
      const resolved = req.resolve('@opencode-ai/plugin');
      const mod = (await import(pathToFileURL(resolved).href)) as { tool?: OpenCodeToolHelper };
      if (typeof mod.tool === 'function' && mod.tool.schema) {
        return mod.tool;
      }
    } catch {
      // try next probe location
    }
  }

  return null;
}

export interface CreateOpenCodePluginOptions {
  config?: Partial<AskContextConfig>;
  engine?: AskContextEngine;
  fetchImpl?: typeof fetch;
  dbPath?: string;
  toolHelper?: OpenCodeToolHelper;
}

export function createOpenCodePlugin(options: CreateOpenCodePluginOptions = {}) {
  const engine = options.engine ?? new AskContextEngine();

  return async function AskContextPlugin(input: OpenCodePluginInput) {
    const execute = async (
      args: AskContextParams,
      context: OpenCodeToolContext,
    ): Promise<string> => {
      const entries = await loadOpenCodeSessionEntries(
        context.sessionID,
        input.client,
        options.dbPath,
      );

      const res = await engine.ask({
        entries,
        params: args,
        sessionKey: `opencode:${context.sessionID}`,
        config: options.config,
        signal: context.abort,
        fetchImpl: options.fetchImpl,
      });

      return res.answer;
    };

    const hostTool = await resolveOpenCodeToolHelper(options.toolHelper, input.directory);
    const registeredTool = hostTool
      ? hostTool({
          description: TOOL_DESCRIPTION,
          args: {
            question: hostTool.schema
              .string()
              .describe(
                'Specific question to answer from the full, uncompressed conversation history.',
              ),
            focus: hostTool.schema
              .string()
              .optional()
              .describe('Optional keywords, topic, file name, or [mXXXX] anchor to guide retrieval.'),
            need_verbatim: hostTool.schema
              .boolean()
              .optional()
              .describe('Set true when exact verbatim quotes, configs, or wording are needed.'),
            scope: hostTool.schema
              .enum(['default', 'early'])
              .optional()
              .describe('Usually omit. Set "early" only to search history before an overflow floor.'),
          },
          execute,
        })
      : {
          description: TOOL_DESCRIPTION,
          args: {
            question: { type: 'string', required: true },
            focus: { type: 'string', required: false },
            need_verbatim: { type: 'boolean', required: false },
            scope: { type: 'string', enum: ['default', 'early'], required: false },
          },
          execute,
        };

    return {
      tool: {
        [TOOL_NAME]: registeredTool,
      },
    };
  };
}

export const AskContextPlugin = createOpenCodePlugin();
export default AskContextPlugin;
