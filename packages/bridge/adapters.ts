import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Agent } from '../core/model.js';

export const supported = ['codex', 'claude', 'antigravity'] as const;
type Adapter = typeof supported[number];
const agentBinaries: Record<Adapter, string[]> = { codex: ['codex'], claude: ['claude'], antigravity: ['agy', 'antigravity'] };
const mcpFiles: Record<Adapter, string> = { codex: '.codex/config.toml', claude: '.mcp.json', antigravity: '.agents/mcp_config.json' };
export function installed(root: string): Adapter[] {
  const windows = process.platform === 'win32';
  const path = process.env.PATH?.split(windows ? ';' : ':') ?? [];
  const suffixes = windows ? ['.exe', '.cmd', '.bat', ''] : [''];
  return supported.filter(agent => {
    const dirs = [...path, join(homedir(), '.local', 'bin'), join(homedir(), '.cargo', 'bin')];
    if (agent === 'antigravity' && windows && process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity'));
    return dirs.some(dir => dir && agentBinaries[agent].some(binary => suffixes.some(ext => existsSync(join(dir.replace(/^"|"$/g, ''), binary + ext))))) ||
      existsSync(join(root, mcpFiles[agent])) || (agent !== 'antigravity' && existsSync(join(root, agent === 'codex' ? '.codex' : '.claude')));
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
  try { renameSync(temp, path); }
  catch (error) { try { unlinkSync(temp); } catch { /* Preserve the original write error. */ } throw error; }
}
const pretty = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const shellArg = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
const mcpArgs = (root: string, script: string, agent: Agent) => [script, 'mcp', '--repo', root, '--agent', agent];
const codexSection = (args: string[]) => '[mcp_servers.consensus]\ncommand = ' + JSON.stringify(process.execPath) + '\nargs = ' + JSON.stringify(args) + '\n';

function matchingEntry(value: unknown, args: string[]) {
  const entry = object(value);
  return entry.command === process.execPath && JSON.stringify(entry.args) === JSON.stringify(args);
}

function jsonConfig(text: string, args: string[], agent: 'claude' | 'antigravity') {
  const json = text ? object(JSON.parse(text)) : {};
  const servers = object(json.mcpServers ?? {});
  const existing = servers.consensus === undefined ? undefined : object(servers.consensus);
  if (existing && matchingEntry(existing, args)) return text;
  const legacyArgs = [...args.slice(0, -1), 'generic'];
  if (existing && !(agent === 'antigravity' && matchingEntry(existing, legacyArgs))) {
    throw new Error('A different Consensus entry already exists. Review it before replacing it.');
  }
  const next = { ...existing, ...(agent === 'claude' ? { type: 'stdio' } : {}), command: process.execPath, args };
  return pretty({ ...json, mcpServers: { ...servers, consensus: next } });
}

export function agentConfig(root: string, script: string, agent: Adapter) {
  const path = join(root, mcpFiles[agent]);
  const text = reading(path);
  const args = mcpArgs(root, script, agent);
  const ready = text && (agent === 'codex'
    ? text.replaceAll('\r\n', '\n').includes(codexSection(args).trimEnd())
    : matchingEntry(object(object(JSON.parse(text)).mcpServers ?? {}).consensus ?? {}, args));
  return { path, ready: Boolean(ready) };
}

export function configure(root: string, script: string, agent: Adapter) {
  if (extname(process.execPath).toLowerCase() === '.cmd') throw new Error('Configure with a Node executable.');
  const args = mcpArgs(root, script, agent);
  const command = process.execPath;
  const mcpPath = join(root, mcpFiles[agent]);
  const mcpText = reading(mcpPath);
  if (agent === 'antigravity') {
    const updated = jsonConfig(mcpText, args, agent);
    if (updated !== mcpText) write(mcpPath, updated);
    return [mcpPath];
  }
  const hookPath = join(root, agent === 'claude' ? '.claude/settings.local.json' : '.codex/hooks.json');
  const hookText = reading(hookPath);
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
    mcpContent = jsonConfig(mcpText, args, agent);
  } else {
    const section = codexSection(args);
    const alreadyConfigured = mcpText.replaceAll('\r\n', '\n').includes(section.trimEnd());
    if (/\[\s*mcp_servers\.(?:consensus|"consensus"|'consensus')\s*\]|^\s*mcp_servers\.consensus\s*=/m.test(mcpText) &&
        !alreadyConfigured) throw new Error('A different Codex Consensus entry already exists.');
    mcpContent = alreadyConfigured ? mcpText : (mcpText.trimEnd() ? mcpText.trimEnd() + '\n\n' : '') + section;
  }
  if (mcpText !== mcpContent) write(mcpPath, mcpContent);
  const finalHooks = pretty({ ...hookJson, hooks });
  if (hookText !== finalHooks) write(hookPath, finalHooks);
  return [mcpPath, hookPath];
}

export function usingAgent(value: string | undefined): Agent | undefined {
  if (!value) return;
  if (value === 'codex' || value === 'claude' || value === 'antigravity' || value === 'generic') return value;
  throw new Error('Choose codex, claude, antigravity or generic for --agent.');
}
