import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createApp } from '../dist/server/app.js';
import { request } from '../dist/bridge/client.js';

const exec = promisify(execFile);
const executable = fileURLToPath(new URL('../bin/consensus.cjs', import.meta.url));
const hidden = { windowsHide: true };
export const git = (cwd, ...args) => exec('git', ['-C', cwd, ...args], hidden);
export async function createFixture({ persistent = false, eventInterval = 75 } = {}) {
  const base = await mkdtemp(join(process.env.CONSENSUS_TEST_TMP ?? tmpdir(), 'consensus-'));
  const alice = join(base, 'alice');
  const bob = join(base, 'bob');
  const database = process.env.CONSENSUS_TEST_DATABASE ?? (persistent ? join(base, 'pgdata') : undefined);
  let app;
  let url;
  const clients = new Set();
  const env = { ...process.env, CONSENSUS_HOME: join(base, 'clients'), CONSENSUS_CREDENTIAL_STORE: 'sqlite', NODE_NO_WARNINGS: '1' };
  const start = async () => {
    app = await createApp({ database, eventInterval });
    url = await app.listen({ host: '127.0.0.1', port: url ? Number(new URL(url).port) : 0 });
    return url;
  };
  const stop = async () => { if (app) await app.close(); app = undefined; };
  const clean = async () => {
    await Promise.all([...clients].map(client => client.close().catch(() => {})));
    await stop();
    // The fixture itself owns this exact temporary directory.
    await rm(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  };
  const cli = async (repo, ...args) => {
    const result = await exec(process.execPath, ['--experimental-sqlite', executable, ...args], { ...hidden, cwd: repo, env, timeout: 20000 });
    return result.stdout.trim();
  };
  const checkpoint = async (repo, agent, event, payload) => {
    const config = JSON.parse(await readFile(join(repo, agent === 'codex' ? '.codex/hooks.json' : '.claude/settings.local.json'), 'utf8'));
    const handler = config.hooks[event][0].hooks[0];
    const command = handler.args ? handler.command : process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
    const args = handler.args ?? (process.platform === 'win32' ?
      ['-NoProfile', '-NonInteractive', '-Command', handler.command] : ['-c', handler.command]);
    return new Promise((done, fail) => {
      const child = spawn(command, args, { ...hidden, cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000 });
      let output = '';
      let errors = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { errors += chunk; });
      child.stdin.on('error', fail);
      child.once('error', fail);
      child.once('close', status => {
        if (status !== 0 || errors) fail(new Error(errors || 'Hook exited with ' + status));
        else {
          try { done(output.trim() ? JSON.parse(output) : null); }
          catch (error) { fail(error); }
        }
      });
      child.stdin.end(JSON.stringify(payload));
    });
  };
  const mcp = async (repo, agent) => {
    const contextChanges = [];
    const client = new Client({ name: 'consensus-demo-' + agent, version: '1.0.0' }, { capabilities: {} });
    const { LoggingMessageNotificationSchema } = await import('@modelcontextprotocol/sdk/types.js');
    client.setNotificationHandler(LoggingMessageNotificationSchema, notification => {
      contextChanges.push({ ...notification.params.data, receivedAt: performance.now() });
    });
    const transport = new StdioClientTransport({
      command: process.execPath, args: ['--experimental-sqlite', executable, 'mcp', '--repo', repo, '--agent', agent],
      cwd: repo, env, stderr: 'pipe',
    });
    transport.stderr?.resume();
    await client.connect(transport);
    clients.add(client);
    return {
      contextChanges, client,
      async tools() { return (await client.listTools()).tools.map(tool => tool.name); },
      async call(name, args, { allowError = false } = {}) {
        const result = await client.callTool({ name, arguments: args });
        const raw = result.content[0].text;
        let data;
        try { data = JSON.parse(raw); }
        catch {
          if (!result.isError) throw new Error(raw);
          data = { error: 'validation', message: raw };
        }
        if (result.isError && !allowError) throw new Error(JSON.stringify(data));
        return data;
      },
    };
  };
  try {
    await start();
    await mkdir(join(alice, 'src'), { recursive: true });
    await git(alice, 'init', '-b', 'main');
    await git(alice, 'config', 'user.name', 'Alex Rivera');
    await git(alice, 'config', 'user.email', 'alex@example.test');
    await writeFile(join(alice, 'src', 'ledger.ts'), "export const total = 0;\n");
    await writeFile(join(alice, 'src', 'report.ts'), "import { total } from './ledger.js';\nexport function report() { return total; }\n");
    await writeFile(join(alice, '.env.example'), 'EXAMPLE=local-only\n');
    await git(alice, 'add', '.');
    await git(alice, 'commit', '-m', 'Initial coordinated repository');
    await git(base, 'clone', alice, bob);
    await git(bob, 'config', 'user.name', 'Sam Patel');
    await git(bob, 'config', 'user.email', 'sam@example.test');
    const init = JSON.parse(await cli(alice, 'init', '--server', url, '--agent', 'codex', '--workspace', 'Ledger service', '--configure', '--json'));
    const joinResult = JSON.parse(await cli(bob, 'join', init.invitation, '--agent', 'claude', '--configure', '--json'));
    const [configCodex, configClaude] = await Promise.all([
      readFile(join(alice, '.codex', 'hooks.json'), 'utf8'), readFile(join(bob, '.claude', 'settings.local.json'), 'utf8'),
    ]);
    return {
      base, alice, bob, cli, checkpoint, mcp, stop, start, clean, env, init, joinResult, configCodex, configClaude,
      get url() { return url; },
      async dashboardToken() { return new URLSearchParams(new URL(await cli(alice, 'dashboard')).hash.slice(1)).get('session'); },
      async auth(path, token, payload) { return request(url, path, { token, payload }); },
    };
  } catch (error) { await clean(); throw error; }
}
export const declaration = (id, title, extra = {}) => ({ id, title, ...extra });
export const event = (entity, expected = 0) => ({
  op: 'declare', key: randomUUID(), expected, entity: { kind: 'task', state: 'planned', ...entity },
});
export const sleep = (ms) => new Promise(done => setTimeout(done, ms));
export async function eventually(fn, duration = 5500) {
  const deadline = Date.now() + duration;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await sleep(80);
  }
  throw new Error('Expected asynchronous synchronization did not complete.');
}
