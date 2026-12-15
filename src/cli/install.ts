import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type InstallTarget = 'dsh' | 'opencode' | 'pi' | 'claude' | 'codex';

export interface InstallOptions {
  dryRun?: boolean;
  local?: boolean;
  profile?: string;
}

export interface InstallActionResult {
  target: InstallTarget;
  applied: boolean;
  summary: string;
  details: string[];
}

function getPackageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..');
}

function commandExists(cmd: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed json
  }
  return {};
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function installPi(opts: InstallOptions): InstallActionResult {
  const pkgSpec = opts.local ? getPackageRoot() : 'npm:ask-your-context';
  const cmdArgs = ['install', pkgSpec];
  if (opts.dryRun || !commandExists('pi')) {
    return {
      target: 'pi',
      applied: false,
      summary: commandExists('pi')
        ? `[dry-run] Would run: pi ${cmdArgs.join(' ')}`
        : '`pi` CLI not found in PATH. Run manually after installing Pi:',
      details: [`pi ${cmdArgs.join(' ')}`],
    };
  }
  execFileSync('pi', cmdArgs, { stdio: 'inherit' });
  return {
    target: 'pi',
    applied: true,
    summary: `Installed ask-your-context extension into Pi (${pkgSpec})`,
    details: [`Ran: pi ${cmdArgs.join(' ')}`],
  };
}

function resolveDshBinary(): string | null {
  const macDesktopDsh = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
  if (process.platform === 'darwin' && fs.existsSync(macDesktopDsh)) {
    return macDesktopDsh;
  }
  if (commandExists('dsh')) return 'dsh';
  return null;
}

function installDsh(opts: InstallOptions): InstallActionResult {
  const pkgSpec = opts.local ? getPackageRoot() : 'ask-your-context';
  const profile = opts.profile || 'web';
  const cmdArgs = ['plugin', '--profile', profile, 'add', pkgSpec];
  const dshBin = resolveDshBinary();

  if (opts.dryRun || !dshBin) {
    const displayBin = dshBin ?? 'dsh';
    return {
      target: 'dsh',
      applied: false,
      summary: dshBin
        ? `[dry-run] Would run: ${JSON.stringify(displayBin)} ${cmdArgs.join(' ')}`
        : '`dsh` CLI not found. Run manually inside your DeepSeek Harness environment:',
      details: [`${displayBin === 'dsh' ? 'dsh' : JSON.stringify(displayBin)} ${cmdArgs.join(' ')}`],
    };
  }
  execFileSync(dshBin, cmdArgs, { stdio: 'inherit' });
  return {
    target: 'dsh',
    applied: true,
    summary: `Installed ask-your-context Cordis plugin into DeepSeek Harness profile "${profile}" (${pkgSpec})`,
    details: [`Ran: ${dshBin} ${cmdArgs.join(' ')}`],
  };
}

function installOpenCode(opts: InstallOptions): InstallActionResult {
  const xdgConfig = process.env['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config');
  const openCodeConfigDir = path.join(xdgConfig, 'opencode');

  // Published npm package: register directly in opencode.json -> "plugin": ["ask-your-context"]
  // (OpenCode natively loads our root entry `dist/index.js` without needing a shim file.)
  if (!opts.local) {
    const configPath = path.join(openCodeConfigDir, 'opencode.json');
    if (opts.dryRun) {
      return {
        target: 'opencode',
        applied: false,
        summary: `[dry-run] Would register "ask-your-context" in ${configPath}`,
        details: [
          'Or run natively: opencode plugin ask-your-context',
          `Config update: { "plugin": ["ask-your-context"] } -> ${configPath}`,
        ],
      };
    }

    const cfg = readJsonObject(configPath);
    const plugins = Array.isArray(cfg['plugin']) ? [...(cfg['plugin'] as unknown[])] : [];
    if (!plugins.includes('ask-your-context')) {
      plugins.push('ask-your-context');
    }
    cfg['plugin'] = plugins;
    writeJsonAtomic(configPath, cfg);

    return {
      target: 'opencode',
      applied: true,
      summary: `Registered "ask-your-context" plugin in ${configPath}`,
      details: ['OpenCode loads it natively on next start (zero shim needed).'],
    };
  }

  // Local source mode: write a thin shim under ~/.config/opencode/plugins/
  const pluginDir = path.join(openCodeConfigDir, 'plugins');
  const shimPath = path.join(pluginDir, 'ask-your-context.ts');
  const importSpec = path.join(getPackageRoot(), 'dist', 'adapters', 'opencode.js');
  const shimContent =
    `// Installed by ask-ctx install opencode --local\n` +
    `import { tool } from "@opencode-ai/plugin";\n` +
    `import { createOpenCodePlugin } from ${JSON.stringify(importSpec)};\n` +
    `export const AskContextPlugin = createOpenCodePlugin({ toolHelper: tool });\n` +
    `export default AskContextPlugin;\n`;

  if (opts.dryRun) {
    return {
      target: 'opencode',
      applied: false,
      summary: `[dry-run] Would write local OpenCode plugin shim to ${shimPath}`,
      details: [shimContent.trim()],
    };
  }

  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(shimPath, shimContent, 'utf8');
  return {
    target: 'opencode',
    applied: true,
    summary: `Installed local OpenCode plugin shim at ${shimPath}`,
    details: [
      `Imports: ${importSpec}`,
      'OpenCode automatically loads plugins in ~/.config/opencode/plugins/.',
    ],
  };
}

function installClaude(opts: InstallOptions): InstallActionResult {
  const pkgRoot = getPackageRoot();
  const hookScript = path.join(pkgRoot, '.claude-plugin', 'hooks', 'session-start.mjs');
  const mcpBin = path.join(pkgRoot, 'dist', 'bin', 'mcp.js');
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  const claudeJsonPath = path.join(os.homedir(), '.claude.json');

  const mcpEntry = opts.local
    ? { command: 'node', args: [mcpBin] }
    : { command: 'npx', args: ['-y', '-p', 'ask-your-context', 'ask-ctx-mcp'] };

  const hookCommand = `node ${JSON.stringify(hookScript)}`;

  if (opts.dryRun) {
    return {
      target: 'claude',
      applied: false,
      summary: `[dry-run] Would configure Claude Code MCP (${claudeJsonPath}) and SessionStart hook (${settingsPath})`,
      details: [
        `MCP server "ask-context": ${JSON.stringify(mcpEntry)}`,
        `SessionStart hook: ${hookCommand}`,
      ],
    };
  }

  // 1. Register MCP server in ~/.claude.json
  const claudeConfig = readJsonObject(claudeJsonPath);
  const mcpServers =
    claudeConfig['mcpServers'] && typeof claudeConfig['mcpServers'] === 'object'
      ? ({ ...(claudeConfig['mcpServers'] as Record<string, unknown>) })
      : {};
  mcpServers['ask-context'] = mcpEntry;
  claudeConfig['mcpServers'] = mcpServers;
  writeJsonAtomic(claudeJsonPath, claudeConfig);

  // 2. Register SessionStart hook in ~/.claude/settings.json (idempotent)
  const settings = readJsonObject(settingsPath);
  const hooks =
    settings['hooks'] && typeof settings['hooks'] === 'object'
      ? ({ ...(settings['hooks'] as Record<string, unknown>) })
      : {};
  const sessionStartList = Array.isArray(hooks['SessionStart'])
    ? [...(hooks['SessionStart'] as unknown[])]
    : [];

  const alreadyHooked = JSON.stringify(sessionStartList).includes('session-start.mjs');
  if (!alreadyHooked) {
    sessionStartList.push({
      hooks: [{ type: 'command', command: hookCommand }],
    });
  }
  hooks['SessionStart'] = sessionStartList;
  settings['hooks'] = hooks;
  writeJsonAtomic(settingsPath, settings);

  return {
    target: 'claude',
    applied: true,
    summary: 'Installed ask-context MCP server and SessionStart hook for Claude Code',
    details: [
      `MCP config updated: ${claudeJsonPath}`,
      `SessionStart hook updated: ${settingsPath}`,
    ],
  };
}

function installCodex(opts: InstallOptions): InstallActionResult {
  const pkgRoot = getPackageRoot();
  const mcpBin = path.join(pkgRoot, 'dist', 'bin', 'mcp.js');
  const codexCmdArgs = opts.local
    ? ['mcp', 'add', 'ask-context', '--', 'node', mcpBin]
    : ['mcp', 'add', 'ask-context', '--', 'npx', '-y', '-p', 'ask-your-context', 'ask-ctx-mcp'];

  if (!opts.dryRun && commandExists('codex')) {
    execFileSync('codex', codexCmdArgs, { stdio: 'inherit' });
    return {
      target: 'codex',
      applied: true,
      summary: 'Registered ask-context MCP server in Codex CLI',
      details: [`Ran: codex ${codexCmdArgs.join(' ')}`],
    };
  }

  // Fallback: append [mcp_servers.ask-context] block to ~/.codex/config.toml
  const codexConfigPath = path.join(
    process.env['CODEX_HOME'] || path.join(os.homedir(), '.codex'),
    'config.toml',
  );
  const tomlBlock = opts.local
    ? `\n[mcp_servers.ask-context]\ncommand = "node"\nargs = [${JSON.stringify(mcpBin)}]\n`
    : `\n[mcp_servers.ask-context]\ncommand = "npx"\nargs = ["-y", "-p", "ask-your-context", "ask-ctx-mcp"]\n`;

  if (opts.dryRun) {
    return {
      target: 'codex',
      applied: false,
      summary: `[dry-run] Would configure Codex MCP via CLI or ${codexConfigPath}`,
      details: [`codex ${codexCmdArgs.join(' ')}`, tomlBlock.trim()],
    };
  }

  fs.mkdirSync(path.dirname(codexConfigPath), { recursive: true });
  const existing = fs.existsSync(codexConfigPath) ? fs.readFileSync(codexConfigPath, 'utf8') : '';
  if (!existing.includes('[mcp_servers.ask-context]')) {
    fs.writeFileSync(codexConfigPath, `${existing.trimEnd()}\n${tomlBlock}`, 'utf8');
  }

  return {
    target: 'codex',
    applied: true,
    summary: `Configured ask-context MCP server in ${codexConfigPath}`,
    details: [tomlBlock.trim()],
  };
}

export function runInstall(
  target: InstallTarget,
  opts: InstallOptions = {},
): InstallActionResult {
  switch (target) {
    case 'pi':
      return installPi(opts);
    case 'dsh':
      return installDsh(opts);
    case 'opencode':
      return installOpenCode(opts);
    case 'claude':
      return installClaude(opts);
    case 'codex':
      return installCodex(opts);
  }
}
