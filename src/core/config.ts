import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AskContextConfig } from './types.js';

export const DEFAULT_CONFIG: AskContextConfig = {
  apiKey: '',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  timeoutMs: 60_000,
  maxToolOutputChars: 8_000,
  inlineLimitChars: 8_000,
  allowFilePointer: true,
  redactSecrets: true,
  maxResponseTokens: 4_096,
  softContextTokenBudget: 900_000,
  overflowStepTokens: 200_000,
  showTelemetryFooter: true,
  temperature: 0,
  debug: false,
};

export function getConfigFilePath(): string {
  const xdg = process.env['XDG_CONFIG_HOME'];
  const base = xdg && xdg.trim() ? xdg : path.join(os.homedir(), '.config');
  return path.join(base, 'ask-your-context', 'config.json');
}

function readConfigFile(filePath: string): Partial<AskContextConfig> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Partial<AskContextConfig>;
  } catch {
    return {};
  }
}

function parseBool(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  return undefined;
}

function parseIntOpt(value: string | undefined): number | undefined {
  if (value === undefined || !value.trim()) return undefined;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function readEnvConfig(env: NodeJS.ProcessEnv = process.env): Partial<AskContextConfig> {
  const out: Partial<AskContextConfig> = {};

  const apiKey = env['ASK_CONTEXT_API_KEY'] || env['DEEPSEEK_API_KEY'];
  if (apiKey) out.apiKey = apiKey.trim();

  if (env['ASK_CONTEXT_BASE_URL']) out.baseUrl = env['ASK_CONTEXT_BASE_URL'].trim();
  if (env['ASK_CONTEXT_MODEL']) out.model = env['ASK_CONTEXT_MODEL'].trim();

  const timeoutMs = parseIntOpt(env['ASK_CONTEXT_TIMEOUT_MS']);
  if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;

  const maxToolOutputChars = parseIntOpt(env['ASK_CONTEXT_MAX_TOOL_CHARS']);
  if (maxToolOutputChars !== undefined) out.maxToolOutputChars = maxToolOutputChars;

  const inlineLimitChars = parseIntOpt(env['ASK_CONTEXT_INLINE_LIMIT']);
  if (inlineLimitChars !== undefined) out.inlineLimitChars = inlineLimitChars;

  const maxResponseTokens = parseIntOpt(env['ASK_CONTEXT_MAX_RESPONSE_TOKENS']);
  if (maxResponseTokens !== undefined) out.maxResponseTokens = maxResponseTokens;

  const softBudget = parseIntOpt(env['ASK_CONTEXT_SOFT_BUDGET']);
  if (softBudget !== undefined) out.softContextTokenBudget = softBudget;

  const allowFilePointer = parseBool(env['ASK_CONTEXT_ALLOW_FILE_POINTER']);
  if (allowFilePointer !== undefined) out.allowFilePointer = allowFilePointer;

  const redactSecrets = parseBool(env['ASK_CONTEXT_REDACT_SECRETS']);
  if (redactSecrets !== undefined) out.redactSecrets = redactSecrets;

  const showTelemetryFooter = parseBool(env['ASK_CONTEXT_SHOW_TELEMETRY']);
  if (showTelemetryFooter !== undefined) out.showTelemetryFooter = showTelemetryFooter;

  const debug = parseBool(env['ASK_CONTEXT_DEBUG']);
  if (debug !== undefined) out.debug = debug;

  return out;
}

function stripUndefined<T extends object>(obj?: Partial<T>): Partial<T> {
  if (!obj) return {};
  const result: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      (result as Record<string, unknown>)[k] = v;
    }
  }
  return result;
}

/**
 * Precedence: host overrides > environment variables > ~/.config/ask-your-context/config.json > defaults.
 */
export function loadConfig(
  overrides?: Partial<AskContextConfig>,
  options?: { env?: NodeJS.ProcessEnv; configFilePath?: string },
): AskContextConfig {
  const fileConfig = readConfigFile(options?.configFilePath ?? getConfigFilePath());
  const envConfig = readEnvConfig(options?.env ?? process.env);
  const hostOverrides = stripUndefined(overrides);

  return {
    ...DEFAULT_CONFIG,
    ...stripUndefined(fileConfig),
    ...envConfig,
    ...hostOverrides,
  };
}
