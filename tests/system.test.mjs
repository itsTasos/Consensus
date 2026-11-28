import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { request } from '../dist/bridge/client.js';
import { repositoryId } from '../dist/bridge/git.js';
import { createFixture, declaration, event, eventually, git, sleep } from '../scripts/fixture.mjs';

test('two independent agent adapters coordinate work and recover persistent events', { timeout: 65000 }, async t => {
  const fixture = await createFixture({ persistent: true });
  t.after(fixture.clean);
  const { alice, bob, cli, checkpoint, mcp } = fixture;
  assert.ok(JSON.parse(fixture.configCodex).hooks.UserPromptSubmit.length);
  assert.ok(JSON.parse(fixture.configClaude).hooks.Stop.length);
  assert.equal(fixture.init.workspace, fixture.joinResult.workspace);
  assert.notEqual(fixture.init.member, fixture.joinResult.member);
  const [codex, claude] = await Promise.all([mcp(alice, 'codex'), mcp(bob, 'claude')]);
  assert.equal(codex.client.getServerVersion()?.name, 'consensus');
  assert.equal(claude.client.getServerVersion()?.name, 'consensus');
  assert.deepEqual((await codex.tools()).sort(), ['context', 'explore', 'intent', 'publish', 'status', 'sync']);
  assert.deepEqual(await claude.tools(), await codex.tools());
  const component = declaration('component/ledger', 'Ledger', { kind: 'component' });
  await codex.call('publish', component);
  const contract = declaration('contract/ledger', 'Ledger output v1', { kind: 'contract', requirements: ['Totals are integer cents.'] });
  const first = await codex.call('publish', contract);
  const input = declaration('task/report', 'Deliver the report', { claims: ['src/report.ts'], edges: [{ type: 'depends', to: contract.id }] });
  const task = await claude.call('intent', input);
  const hook = await checkpoint(bob, 'claude', 'UserPromptSubmit', { session_id: 'demo', prompt: '@mesh-task task/report\nprivate local words' });
  assert.match(hook.hookSpecificOutput.additionalContext, /integer cents/);
  assert.doesNotMatch(hook.hookSpecificOutput.additionalContext, /private local words/);
  const hookIntent = await checkpoint(alice, 'codex', 'UserPromptSubmit', { session_id: 'codex',
    prompt: '@mesh-intent task/hook Wire ledger metrics\nlocal developer text' });
  assert.match(hookIntent.hookSpecificOutput.additionalContext, /task\/hook/);
  assert.equal((await codex.call('status', { focus: 'task/hook' })).tasks.length, 1);
  const before = await claude.call('context', { focus: [input.id], budget: 2200 });
  assert.ok(before.items.some(item => item.id === contract.id && item.requirements.includes('Totals are integer cents.')));
  const metric = await claude.call('context', { focus: [input.id], budget: 256 });
  assert.ok(Buffer.byteLength(JSON.stringify(metric)) <= 256);
  assert.ok(metric.omitted.critical > 0);
  await eventually(() => claude.client.getServerVersion());
  await sleep(250);

  const noise = await codex.call('intent', declaration('task/unrelated', 'Unrelated onboarding guide', { claims: ['docs/guide.md'] }));
  await sleep(300);
  assert.ok(!claude.contextChanges.some(change => change.through === noise.rev), 'unrelated update must be suppressed');
  const second = await codex.call('publish', { ...contract, title: 'Ledger output v2', expected: first.rev,
    requirements: ['Totals are signed integer cents.'] });
  await eventually(() => claude.contextChanges.some(change => change.through >= second.rev));
  const delta = await claude.call('sync', { focus: [input.id], since: before.rev, budget: 2200 });
  assert.ok(delta.invalidated.includes(contract.id));
  assert.ok(delta.items.some(item => item.id === contract.id));
  assert.ok(delta.items.every(item => item.id !== 'task/unrelated'));
  assert.ok((await claude.call('status', { focus: input.id })).conflicts.some(conflict => conflict.type === 'stale'));
  await codex.call('intent', declaration('task/duplicate', 'Conflicting report', { claims: ['src/report.ts'] }));
  assert.ok((await claude.call('status', { focus: input.id })).conflicts.some(conflict => conflict.type === 'overlap'));
  assert.equal((await claude.call('publish', { ...contract, expected: second.rev }, { allowError: true })).error, 'forbidden');
  assert.equal((await codex.call('publish', { ...contract, expected: first.rev }, { allowError: true })).error, 'revision_conflict');
  const options = { kind: 'contract', edges: [{ type: 'implements', to: component.id }] };
  await codex.call('intent', declaration('contract/proposal-a', 'Ledger proposal A', { ...options, requirements: ['Return JSON.'] }));
  await claude.call('intent', declaration('contract/proposal-b', 'Ledger proposal B', { ...options, requirements: ['Return XML.'] }));
  assert.ok((await claude.call('status', { focus: 'contract/proposal-b' })).conflicts.some(conflict => conflict.type === 'incompatible'));

  const [updated] = await Promise.all([
    claude.call('intent', { ...input, expected: task.rev }),
    cli(alice, 'scan'),
  ]);
  assert.ok(updated.rev > task.rev);
  const repository = await codex.call('explore', { query: 'ledger' });
  assert.ok(repository.entities.some(item => item.path === 'src/ledger.ts' && item.commit && item.source === 'git'));
  assert.ok((await codex.call('explore', { query: 'report' })).entities.some(item => item.kind === 'symbol'));
  assert.equal((await codex.call('explore', { query: '.env' })).entities.length, 0);
  assert.equal(JSON.parse(await cli(alice, 'scan')).changed, 0);
  assert.ok(JSON.parse(await cli(alice, 'scan', '--full')).changed > 0);

  const cached = await claude.call('context', { focus: [input.id], budget: 2400 });
  await fixture.stop();
  const offline = await claude.call('context', { focus: [input.id], budget: 2400 });
  assert.equal(offline.stale, true);
  assert.equal(offline.data.rev, cached.rev);
  const queued = await claude.call('publish', declaration('decision/offline', 'Offline decision', {
    kind: 'decision', edges: [{ type: 'depends', to: input.id }],
  }));
  assert.equal(queued.queued, true);
  await fixture.start();
  await cli(bob, 'scan');
  assert.equal(JSON.parse(await cli(bob, 'outbox')).filter(item => item.pending).length, 0);
  assert.equal((await claude.call('explore', { id: 'decision/offline' })).history[0].title, 'Offline decision');
  assert.equal((await codex.call('explore', { id: contract.id })).history.length, 2);

  await checkpoint(bob, 'claude', 'UserPromptSubmit', { session_id: 'complete', prompt: '@mesh-task task/report' });
  await writeFile(join(bob, 'src', 'report.ts'), "import { total } from './ledger.js';\nexport function report() { return { total }; }\n");
  await git(bob, 'add', 'src/report.ts');
  await git(bob, 'commit', '-m', 'Implement report', '-m', 'Consensus-Complete: task/report');
  await checkpoint(bob, 'claude', 'Stop', { session_id: 'complete' });
  assert.equal((await claude.call('status', { focus: input.id })).tasks[0].state, 'implemented');
  const overview = await request(fixture.url, 'dashboard', { token: await fixture.dashboardToken() });
  assert.equal(overview.members.length, 2);
  assert.ok(overview.analytics.requests >= 4);
});

test('permissions, invitation isolation, concurrent updates and idempotence', { timeout: 45000 }, async t => {
  const fixture = await createFixture();
  t.after(fixture.clean);
  const { cli, alice } = fixture;
  const dashboard = await fixture.dashboardToken();
  const options = { token: dashboard };
  const invitation = await request(fixture.url, 'invites', { ...options, payload: { role: 'viewer' } });
  const profile = { repository: 'a'.repeat(64), name: 'Third developer', agent: 'generic' };
  await assert.rejects(request(fixture.url, 'join', { payload: { ...profile, code: invitation.code } }), { code: 'repository_mismatch' });
  assert.equal((await request(fixture.url, 'invites', options)).find(row => row.handle === invitation.handle).remaining, 1);
  await request(fixture.url, 'invites/' + invitation.handle, { ...options, method: 'DELETE' });
  await assert.rejects(request(fixture.url, 'join', { payload: { ...profile, code: invitation.code } }), { code: 'invite_unavailable' });
  const readOnly = await request(fixture.url, 'invites', { ...options, payload: { role: 'viewer' } });
  const viewer = await request(fixture.url, 'join', { payload: { ...profile, repository: await repositoryId(alice), code: readOnly.code } });
  assert.equal((await request(fixture.url, 'me', { token: viewer.token })).role, 'viewer');
  await assert.rejects(request(fixture.url, 'events', { token: viewer.token,
    payload: event(declaration('task/viewer', 'Viewer write')) }), { code: 'forbidden' });
  await assert.rejects(request(fixture.url, 'invites', { token: viewer.token, payload: {} }), { code: 'forbidden' });
  await assert.rejects(request(fixture.url, 'session', { ...options, payload: { scope: 'agent' } }), { code: 'forbidden' });
  const [owner, member] = await Promise.all([fixture.mcp(alice, 'codex'), fixture.mcp(fixture.bob, 'claude')]);
  const key = randomUUID();
  const input = declaration('task/reservation', 'Reserve the ledger', { key });
  const first = await owner.call('intent', input);
  assert.equal((await owner.call('intent', input)).rev, first.rev);
  assert.equal((await owner.call('intent', { ...input, title: 'Changed' }, { allowError: true })).error, 'key_reused');
  const edits = await Promise.all(['Update A', 'Update B'].map(title =>
    owner.call('intent', { id: input.id, title, expected: first.rev }, { allowError: true })));
  assert.equal(edits.filter(edit => edit.rev).length, 1);
  assert.equal(edits.filter(edit => edit.error === 'revision_conflict').length, 1);
  assert.equal((await member.call('intent', { id: input.id, title: 'Overwrite' }, { allowError: true })).error, 'forbidden');
  const password = ['sk-proj-', 'abcdefghijklmnopqrstuvwxyz1234567890'].join('');
  assert.equal((await owner.call('publish', { id: 'decision/secret', kind: 'decision', title: 'Sensitive', summary: password },
    { allowError: true })).error, 'validation');
  const other = await request(fixture.url, 'workspaces', { payload: { ...profile, workspace: 'Another workspace' } });
  assert.deepEqual((await request(fixture.url, 'explore', { token: other.token })).entities, []);
  await assert.rejects(request(fixture.url, 'explore?id=' + encodeURIComponent(input.id), { token: other.token }), { code: 'entity_missing' });
  await request(fixture.url, 'members/' + fixture.joinResult.member, { ...options, method: 'DELETE' });
  assert.equal((await member.call('status', {}, { allowError: true })).error, 'bad_credential');
  assert.equal(JSON.parse(await cli(alice, 'status')).tasks.length, 1);
});
