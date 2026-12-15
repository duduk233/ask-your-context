import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { DEFAULT_CONFIG, getConfigFilePath } from '../core/config.js';
import type { AskContextConfig } from '../core/types.js';

export interface InitConfigOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  allowFilePointer?: boolean;
  redactSecrets?: boolean;
  configPath?: string;
  interactive?: boolean;
}

export interface InitConfigResult {
  configPath: string;
  written: Partial<AskContextConfig>;
}

function readExistingConfig(filePath: string): Partial<AskContextConfig> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Partial<AskContextConfig>;
    }
  } catch {
    // ignore corrupt existing file
  }
  return {};
}

/**
 * Initializes or updates `~/.config/ask-your-context/config.json` with owner-only
 * permissions (`0o600`), ensuring GUI Desktop apps (DeepSeek Harness Desktop,
 * Cherry Studio, Cursor) can read config without relying on shell rc exports.
 */
export async function runInit(options: InitConfigOptions = {}): Promise<InitConfigResult> {
  const configPath = path.resolve(options.configPath ?? getConfigFilePath());
  const existing = readExistingConfig(configPath);

  let apiKey =
    options.apiKey?.trim() ||
    existing.apiKey?.trim() ||
    process.env['ASK_CONTEXT_API_KEY']?.trim() ||
    process.env['DEEPSEEK_API_KEY']?.trim() ||
    '';

  const shouldPrompt =
    options.interactive !== false && !apiKey && Boolean(process.stdin.isTTY);

  if (shouldPrompt) {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      const answer = await rl.question('DeepSeek / OpenAI-compatible API key: ');
      apiKey = answer.trim();
    } finally {
      rl.close();
    }
  }

  if (!apiKey) {
    throw new Error(
      'Missing API key. Pass --api-key <key>, set DEEPSEEK_API_KEY, or run in an interactive terminal.',
    );
  }

  const next: Partial<AskContextConfig> = {
    ...existing,
    apiKey,
    baseUrl: options.baseUrl?.trim() || existing.baseUrl || DEFAULT_CONFIG.baseUrl,
    model: options.model?.trim() || existing.model || DEFAULT_CONFIG.model,
  };

  if (options.allowFilePointer !== undefined) {
    next.allowFilePointer = options.allowFilePointer;
  }
  if (options.redactSecrets !== undefined) {
    next.redactSecrets = options.redactSecrets;
  }

  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, configPath);

  return { configPath, written: next };
}
