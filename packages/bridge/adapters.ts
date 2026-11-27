import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Agent } from '../core/model.js';

export const supported = ['codex', 'claude'] as const;
type Adapter = typeof supported[number];
const agentBinary: Record<Adapter, string> = { codex: 'codex', claude: 'claude' };
export function installed(root: string): Adapter[] {
  const windows = process.platform === 'win32';
  const path = process.env.PATH?.split(windows ? ';' : ':') ?? [];
  const suffixes = windows ? ['.exe', '.cmd', '.bat', ''] : [''];
  return supported.filter(agent => {
    const dirs = [...path, join(homedir(), '.local', 'bin'), join(homedir(), '.cargo', 'bin')];
    return dirs.some(dir => dir && suffixes.some(ext => existsSync(join(dir.replace(/^"|"$/g, ''), agentBinary[agent] + ext)))) ||
      existsSync(join(root, agent === 'codex' ? '.codex' : '.claude'));
  });
}
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object in agent configuration.');
  return value as Record<string, unknown>;
};
function reading(path: string) {
  for (const target of [dirname(path), path]) {
    try {
      if (lstatSync(target).isSymbolicLink()) throw new Error('Refusing to edit a linked agent configuration: ' + target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return existsSync(path) ? readFileSync(path, 'utf8').replace(/^\uFEFF/, '') : '';
}
function write(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, value, { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
}
const pretty = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const shellArg = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

export function configure(root: string, script: string, agent: Adapter) {
  if (extname(process.execPath).toLowerCase() === '.cmd') throw new Error('Configure with a Node executable.');
  const args = [script, 'mcp', '--repo', root, '--agent', agent];
  const command = process.execPath;
  const hookPath = join(root, agent === 'claude' ? '.claude/settings.local.json' : '.codex/hooks.json');
  const mcpPath = join(root, agent === 'claude' ? '.mcp.json' : '.codex/config.toml');
  const hookText = reading(hookPath);
  const mcpText = reading(mcpPath);
  const hookJson = hookText ? object(JSON.parse(hookText)) : {};
  const hooks = object(hookJson.hooks ?? {});
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    const hookArgs = [script, 'hook', event, '--repo', root, '--agent', agent];
    // Codex can use either PowerShell or cmd.exe on Windows. Keep filesystem paths out of shell syntax.
    const encodedArgs = Buffer.from(JSON.stringify(hookArgs)).toString('base64');
    const windowsHook = 'node -e "const a=JSON.parse(Buffer.from(\'' + encodedArgs +
      '\',\'base64\'));process.argv.splice(1,0,...a);require(a[0])"';
    const handler = agent === 'claude' ? { type: 'command', command, args: hookArgs, timeout: 12 } : {
      type: 'command', command: process.platform === 'win32'
        ? windowsHook
        : [command, ...hookArgs].map(shellArg).join(' '),
      timeout: 12,
    };
    const current = hooks[event] ?? [];
    if (!Array.isArray(current)) throw new Error('Invalid ' + event + ' hook list.');
    if (!current.some(row => Array.isArray(row?.hooks) &&
        row.hooks.some((existing: { command?: string; args?: string[] }) =>
          existing.command === handler.command && JSON.stringify(existing.args) === JSON.stringify('args' in handler ? handler.args : undefined)))) {
      hooks[event] = [...current, { hooks: [handler] }];
    }
  }
  let mcpContent: string;
  if (agent === 'claude') {
    const json = mcpText ? object(JSON.parse(mcpText)) : {};
    const servers = object(json.mcpServers ?? {});
    const next = { type: 'stdio', command, args };
    if (servers.consensus && JSON.stringify(servers.consensus) !== JSON.stringify(next)) throw new Error('A different Claude Consensus entry already exists.');
    mcpContent = pretty({ ...json, mcpServers: { ...servers, consensus: next } });
  } else {
    const section = '[mcp_servers.consensus]\ncommand = ' + JSON.stringify(command) + '\nargs = ' + JSON.stringify(args) + '\n';
    if (/\[\s*mcp_servers\.(?:consensus|"consensus"|'consensus')\s*\]|^\s*mcp_servers\.consensus\s*=/m.test(mcpText) &&
        !mcpText.includes(section)) throw new Error('A different Codex Consensus entry already exists.');
    mcpContent = mcpText.includes(section) ? mcpText : (mcpText.trimEnd() ? mcpText.trimEnd() + '\n\n' : '') + section;
  }
  if (mcpText !== mcpContent) write(mcpPath, mcpContent);
  const finalHooks = pretty({ ...hookJson, hooks });
  if (hookText !== finalHooks) write(hookPath, finalHooks);
  return [mcpPath, hookPath];
}

export function usingAgent(value: string | undefined): Agent | undefined {
  if (!value) return;
  if (value === 'codex' || value === 'claude' || value === 'generic') return value;
  throw new Error('Choose codex, claude or generic for --agent.');
}
