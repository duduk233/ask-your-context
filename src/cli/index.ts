import { startMcpServer } from '../adapters/mcp.js';
import { askContext } from '../core/engine.js';
import { readAnyTranscriptFile } from '../transcripts/generic.js';
import { resolveSessionTranscript } from '../transcripts/resolver.js';
import { runDoctor } from './doctor.js';
import { runInit } from './init.js';
import { runInstall, type InstallTarget } from './install.js';

const VALID_TARGETS: ReadonlySet<string> = new Set(['dsh', 'opencode', 'pi', 'claude', 'codex']);

function printHelp(): void {
  console.log(`ask-ctx — Ask Your Context CLI

Usage:
  ask-ctx init [--api-key <key>] [--base-url <url>] [--model <model>] [--no-file-pointer]
  ask-ctx install <dsh|opencode|pi|claude|codex> [--local] [--dry-run] [--profile <name>]
  ask-ctx doctor [--ping]
  ask-ctx ask [--file <transcript-path>] [--focus <hint>] [--verbatim] "<question>"
  ask-ctx mcp

Examples:
  ask-ctx init --api-key sk-...
  ask-ctx install pi
  ask-ctx install opencode
  ask-ctx install dsh --profile web
  ask-ctx install claude
  ask-ctx install codex
  ask-ctx doctor --ping
  ask-ctx ask --file ./session.jsonl "What auth header name did I specify earlier?"
`);
}

export async function runCli(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;

  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    printHelp();
    return 0;
  }

  if (sub === 'mcp') {
    startMcpServer();
    return 0;
  }

  if (sub === 'init') {
    let apiKey: string | undefined;
    let baseUrl: string | undefined;
    let model: string | undefined;
    let configPath: string | undefined;
    let allowFilePointer: boolean | undefined;

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === '--api-key') apiKey = rest[++i];
      else if (arg === '--base-url') baseUrl = rest[++i];
      else if (arg === '--model') model = rest[++i];
      else if (arg === '--config') configPath = rest[++i];
      else if (arg === '--no-file-pointer') allowFilePointer = false;
      else if (arg === '--file-pointer') allowFilePointer = true;
    }

    const result = await runInit({
      apiKey,
      baseUrl,
      model,
      configPath,
      allowFilePointer,
    });
    console.log(`Saved configuration to ${result.configPath} (mode 0600)`);
    console.log(`  baseUrl: ${result.written.baseUrl}`);
    console.log(`  model:   ${result.written.model}`);
    return 0;
  }

  if (sub === 'install') {
    const target = rest[0];
    if (!target || !VALID_TARGETS.has(target)) {
      console.error(
        `Invalid install target: ${target ?? '(missing)'}. Expected one of: dsh, opencode, pi, claude, codex`,
      );
      return 1;
    }
    const dryRun = rest.includes('--dry-run');
    const local = rest.includes('--local');
    const profileIdx = rest.indexOf('--profile');
    const profile = profileIdx !== -1 ? rest[profileIdx + 1] : undefined;

    const result = runInstall(target as InstallTarget, { dryRun, local, profile });
    console.log(result.summary);
    for (const line of result.details) {
      console.log(`  ${line}`);
    }
    return 0;
  }

  if (sub === 'doctor') {
    const ping = rest.includes('--ping');
    const report = await runDoctor({ ping });
    let hasFail = false;
    for (const check of report.checks) {
      const icon = check.status === 'ok' ? 'OK  ' : check.status === 'warn' ? 'WARN' : 'FAIL';
      if (check.status === 'fail') hasFail = true;
      console.log(`[${icon}] ${check.name}: ${check.detail}`);
    }
    return hasFail ? 1 : 0;
  }

  if (sub === 'ask') {
    let filePath: string | undefined;
    let focus: string | undefined;
    let needVerbatim = false;
    const positional: string[] = [];

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === '--file' || arg === '-f') {
        filePath = rest[++i];
      } else if (arg === '--focus') {
        focus = rest[++i];
      } else if (arg === '--verbatim') {
        needVerbatim = true;
      } else {
        positional.push(arg);
      }
    }

    const question = positional.join(' ').trim();
    if (!question) {
      console.error('Missing question. Usage: ask-ctx ask [--file <path>] "<question>"');
      return 1;
    }

    let entries;
    let sessionKey: string;
    if (filePath) {
      entries = readAnyTranscriptFile(filePath);
      sessionKey = `file:${filePath}`;
    } else {
      const resolved = await resolveSessionTranscript();
      if (!resolved) {
        console.error(
          'Could not auto-discover a session transcript in the current directory. Pass --file <path>.',
        );
        return 1;
      }
      entries = resolved.entries;
      sessionKey = resolved.sessionKey;
    }

    const res = await askContext({
      entries,
      params: { question, focus, need_verbatim: needVerbatim },
      sessionKey,
    });
    console.log(res.answer);
    return 0;
  }

  console.error(`Unknown command: ${sub}`);
  printHelp();
  return 1;
}
