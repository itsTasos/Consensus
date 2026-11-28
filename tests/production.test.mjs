import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { createApp } from '../dist/server/app.js';
import { openDatabase } from '../dist/server/db.js';
import { request } from '../dist/bridge/client.js';
import { repositoryId } from '../dist/bridge/git.js';
import { createFixture, declaration, event, eventually } from '../scripts/fixture.mjs';

const exec = promisify(execFile);

test('migrations adopt an existing schema and preserve its workspace across restarts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'consensus-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  const location = join(directory, 'database');
  const legacy = await PGlite.create(location);
  try {
    await legacy.exec("CREATE TABLE workspaces (id text PRIMARY KEY, name text NOT NULL, repository text NOT NULL, head bigint NOT NULL DEFAULT 0);");
    await legacy.query("INSERT INTO workspaces VALUES('legacy','Existing team','repository',7)");
  } finally { await legacy.close(); }
  for (let i = 0; i < 2; i++) {
    const db = await openDatabase(location);
    try {
      assert.deepEqual((await db.rows('SELECT version FROM schema_migrations ORDER BY version')).map(row => row.version), [1, 2]);
      assert.deepEqual(await db.rows("SELECT name FROM workspaces WHERE id='legacy' AND head=7"), [{ name: 'Existing team' }]);
    } finally { await db.close(); }
  }
});

test('readiness, protected metrics and the Antigravity doctor use the real MCP entry', { timeout: 45000 }, async t => {
  const app = await createApp({ metricsToken: 'metrics-check-only-without-customer-data' });
  t.after(() => app.close());
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  for (const route of ['/health', '/ready']) assert.equal((await fetch(url + route)).status, 200);
  assert.equal((await fetch(url + '/metrics')).status, 401);
  const metrics = await fetch(url + '/metrics', { headers: { authorization: 'Bearer metrics-check-only-without-customer-data' } });
  assert.equal(metrics.status, 200);
  const output = await metrics.text();
  assert.match(output, /consensus_websocket_connections 0/);
  assert.doesNotMatch(output, /metrics-check-only/);

  const fixture = await createFixture();
  t.after(fixture.clean);
  const directory = join(fixture.bob, '.agents');
  const filename = join(directory, 'mcp_config.json');
  await mkdir(directory);
  await writeFile(filename, JSON.stringify({ mcpServers: { other: { command: 'keep-this' } } }));
  await fixture.cli(fixture.bob, 'configure', '--agent', 'antigravity', '--configure');
  const firstConfig = await readFile(filename, 'utf8');
  assert.equal(JSON.parse(firstConfig).mcpServers.other.command, 'keep-this');
  assert.equal(JSON.parse(firstConfig).mcpServers.consensus.args.at(-1), 'antigravity');
  await fixture.cli(fixture.bob, 'configure', '--agent', 'antigravity', '--configure');
  assert.equal(await readFile(filename, 'utf8'), firstConfig);
  const doctor = JSON.parse(await fixture.cli(fixture.bob, 'doctor', '--agent', 'antigravity'));
  assert.equal(doctor.ok, true);
  assert.ok(doctor.checks.some(check => check.check === 'mcp subprocess' && check.ok));
});

test('a recovery code restores ownership once, invalidates prior sessions and writes a scoped audit trail', { timeout: 45000 }, async t => {
  const fixture = await createFixture();
  t.after(fixture.clean);
  const token = await fixture.dashboardToken();
  await assert.rejects(request(fixture.url, 'owner/recovery-code', { token, payload: {} }), { code: 'forbidden' });
  const old = await fixture.cli(fixture.alice, 'recovery-code');
  const code = await fixture.cli(fixture.alice, 'recovery-code');
  const { code: oldCode } = JSON.parse(Buffer.from(old.slice(4), 'base64url'));
  const profile = { workspace: fixture.init.workspace, agent: 'codex', repository: await repositoryId(fixture.alice) };
  await assert.rejects(request(fixture.url, 'owner/recover', { payload: { ...profile, code: oldCode } }), { code: 'recovery_unavailable' });
  const { code: active } = JSON.parse(Buffer.from(code.slice(4), 'base64url'));
  await assert.rejects(request(fixture.url, 'owner/recover', { payload: { ...profile, code: active, repository: 'f'.repeat(64) } }), { code: 'repository_mismatch' });
  const recovered = JSON.parse(await fixture.cli(fixture.alice, 'recover', code, '--no-configure'));
  assert.equal(recovered.member, fixture.init.member);
  assert.equal(recovered.workspace, fixture.init.workspace);
  await assert.rejects(request(fixture.url, 'dashboard', { token }), { code: 'bad_credential' });
  await assert.rejects(request(fixture.url, 'owner/recover', { payload: { ...profile, code: active } }), { code: 'recovery_unavailable' });
  const audit = JSON.parse(await fixture.cli(fixture.alice, 'access-audit'));
  assert.equal(audit[0].action, 'owner_recovered');
  assert.ok(!JSON.stringify(audit).includes(active));
  await assert.rejects(fixture.cli(fixture.bob, 'access-audit'));
});

test('PostgreSQL readiness and backup restore retain access, revisions and idempotency', {
  skip: process.env.CONSENSUS_TEST_RESTORE !== '1', timeout: 65000,
}, async t => {
  const base = new URL(process.env.CONSENSUS_TEST_DATABASE);
  const admin = new pg.Client({ connectionString: base.href });
  await admin.connect();
  const tag = randomUUID().replaceAll('-', '');
  const source = 'consensus_source_' + tag;
  const target = 'consensus_target_' + tag;
  const databases = [];
  const apps = [];
  const directory = await mkdtemp(join(tmpdir(), 'consensus-restore-'));
  t.after(async () => {
    await Promise.all(apps.map(app => app.close()));
    try { for (const database of databases) await admin.query('DROP DATABASE ' + database); }
    finally { await admin.end(); await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); }
  });
  for (const database of [source, target]) {
    await admin.query('CREATE DATABASE ' + database);
    databases.push(database);
  }
  const start = async database => {
    const uri = new URL(base);
    uri.pathname = '/' + database;
    const app = await createApp({ database: uri.href });
    apps.push(app);
    return { app, url: await app.listen({ host: '127.0.0.1', port: 0 }) };
  };
  const active = await start(source);
  const owner = await request(active.url, 'workspaces', { payload: { workspace: 'Restore drill', name: 'Owner', agent: 'codex', repository: 'a'.repeat(64) } });
  const options = { token: owner.token };
  const change = event(declaration('task/recover', 'Restore the revision history'));
  const first = await request(active.url, 'events', { ...options, payload: change });
  await admin.query('ALTER DATABASE ' + source + ' WITH ALLOW_CONNECTIONS false');
  try {
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1', [source]);
    await eventually(async () => (await fetch(active.url + '/ready')).status === 503);
    assert.equal((await fetch(active.url + '/health')).status, 200);
  } finally { await admin.query('ALTER DATABASE ' + source + ' WITH ALLOW_CONNECTIONS true'); }
  await eventually(async () => (await fetch(active.url + '/ready')).status === 200);

  const env = { ...process.env, PGHOST: base.hostname, PGPORT: base.port || '5432', PGUSER: decodeURIComponent(base.username),
    PGPASSWORD: decodeURIComponent(base.password), PGSSLMODE: base.searchParams.get('sslmode') ?? 'prefer' };
  const archive = join(directory, 'consensus.dump');
  const database = (name, command, output = archive) => exec(process.execPath, ['scripts/database.mjs', command, output], { env: { ...env, PGDATABASE: name } });
  await database(source, 'backup');
  await assert.rejects(database(source, 'backup'), /already exists/);
  await database(source, 'backup', directory);
  assert.ok((await readdir(directory)).some(file => /^consensus-\d{8}T.*\.dump$/.test(file)));
  await database(target, 'restore');
  await assert.rejects(database(target, 'restore'), /fresh, empty database/);
  const reloaded = await start(target);
  assert.equal((await request(reloaded.url, 'dashboard', options)).workspace.rev, first.rev);
  assert.equal((await request(reloaded.url, 'events', { ...options, payload: change })).duplicate, true);
  assert.equal((await request(reloaded.url, 'explore?id=task%2Frecover', options)).history[0].title, 'Restore the revision history');
  const next = await request(reloaded.url, 'events', { ...options, payload: event(declaration('task/recover', 'Keep working'), first.rev) });
  assert.equal(next.rev, first.rev + 1);
});
