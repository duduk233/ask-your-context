import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfigFilePath, loadConfig } from '../core/config.js';
import {
  getDefaultHookPointerPath,
  resolveSessionTranscript,
} from '../transcripts/resolver.js';

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
}

function fileContains(filePath: string, needle: string): boolean {
  try {
    if (!fs.existsSync(filePath)) return false;
    return fs.readFileSync(filePath, 'utf8').includes(needle);
  } catch {
    return false;
  }
}

export async function runDoctor(options: { cwd?: string; ping?: boolean } = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const config = loadConfig();
  const configPath = getConfigFilePath();

  // 1. Node runtime
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  checks.push({
    name: 'Node.js runtime',
    status: major >= 20 ? 'ok' : 'fail',
    detail: `v${process.versions.node} (requires >= 20.0.0)`,
  });

  // 2. API key & endpoint
  checks.push({
    name: 'API Key',
    status: config.apiKey ? 'ok' : 'fail',
    detail: config.apiKey
      ? `configured (${config.apiKey.slice(0, 6)}... via env/config)`
      : `missing — set DEEPSEEK_API_KEY, ASK_CONTEXT_API_KEY, or write ${configPath}`,
  });

  checks.push({
    name: 'Long-context endpoint',
    status: 'ok',
    detail: `${config.baseUrl} (model=${config.model}, budget=${Math.round(config.softContextTokenBudget / 1000)}k tok)`,
  });

  // 3. Config file presence
  checks.push({
    name: 'Config file',
    status: 'ok',
    detail: fs.existsSync(configPath) ? `found at ${configPath}` : `optional (not present at ${configPath})`,
  });

  // 4. Transcript auto-discovery in cwd
  const resolved = await resolveSessionTranscript({ cwd });
  if (resolved) {
    checks.push({
      name: 'Workspace transcript discovery',
      status: 'ok',
      detail: `source=${resolved.source}, entries=${resolved.entries.length}, path=${resolved.transcriptPath ?? resolved.sessionKey}`,
    });
  } else {
    checks.push({
      name: 'Workspace transcript discovery',
      status: 'warn',
      detail: `no Claude Code / Codex / OpenCode transcript found for ${cwd} (expected if running outside an active session)`,
    });
  }

  // 5. Hook pointer status
  const pointerPath = getDefaultHookPointerPath();
  checks.push({
    name: 'Claude SessionStart pointer',
    status: fs.existsSync(pointerPath) ? 'ok' : 'warn',
    detail: fs.existsSync(pointerPath)
      ? `active at ${pointerPath}`
      : 'not yet populated (created automatically when Claude Code starts with SessionStart hook)',
  });

  // 6. Duplicate-registration conflict guard (native plugin + MCP both configured in OpenCode)
  const opencodeShim = path.join(os.homedir(), '.config', 'opencode', 'plugins', 'ask-your-context.ts');
  const opencodeJson = path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
  const hasNativeOpenCode = fs.existsSync(opencodeShim);
  const hasOpenCodeMcp = fileContains(opencodeJson, 'ask-ctx-mcp') || fileContains(opencodeJson, 'ask-your-context');
  if (hasNativeOpenCode && hasOpenCodeMcp) {
    checks.push({
      name: 'Duplicate tool guard (OpenCode)',
      status: 'warn',
      detail:
        'Both OpenCode native plugin shim and opencode.json entry were detected. Keep only one to avoid exposing duplicate ask_context tools.',
    });
  } else {
    checks.push({
      name: 'Duplicate tool guard',
      status: 'ok',
      detail: 'no conflicting native+MCP duplicate registrations detected',
    });
  }

  // 7. Optional live API ping
  if (options.ping && config.apiKey) {
    try {
      const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/models`;
      const resp = await fetch(endpoint, {
        headers: { authorization: `Bearer ${config.apiKey}` },
        signal: AbortSignal.timeout(10_000),
      });
      checks.push({
        name: 'API connectivity (--ping)',
        status: resp.ok ? 'ok' : 'fail',
        detail: `GET ${endpoint} -> HTTP ${resp.status}`,
      });
    } catch (err) {
      checks.push({
        name: 'API connectivity (--ping)',
        status: 'fail',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { checks };
}
