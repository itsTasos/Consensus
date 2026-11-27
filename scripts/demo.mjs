import assert from 'node:assert/strict';
import { createFixture, declaration, eventually, sleep } from './fixture.mjs';

const fixture = await createFixture({ persistent: true });
try {
  const codex = await fixture.mcp(fixture.alice, 'codex');
  const claude = await fixture.mcp(fixture.bob, 'claude');
  const contract = declaration('contract/ledger', 'Ledger contract', { kind: 'contract', requirements: ['Amounts are integer cents.'] });
  const task = declaration('task/report', 'Implement daily report', {
    claims: ['src/report.ts'], edges: [{ to: contract.id, type: 'depends' }],
  });
  const agreement = await codex.call('publish', contract);
  const plan = await claude.call('intent', task);
  const capsule = await claude.call('context', { focus: [task.id], budget: 1700 });
  assert.ok(capsule.items.some(item => item.id === contract.id));
  console.log('Joined two independent clones:', fixture.init.member, fixture.joinResult.member);
  console.log('Claude Code adapter retrieved the ledger dependency:', capsule.items.map(item => item.id).join(', '));
  const hook = await fixture.checkpoint(fixture.bob, 'claude', 'UserPromptSubmit', { prompt: '@mesh-task task/report', session_id: 'demo' });
  assert.match(hook.hookSpecificOutput.additionalContext, /integer cents/);
  await sleep(250);
  const noise = await codex.call('intent', declaration('task/docs', 'Revise documentation', { claims: ['docs/guide.md'] }));
  await sleep(250);
  assert.ok(!claude.contextChanges.some(change => change.through === noise.rev));
  const newer = await codex.call('publish', { ...contract, expected: agreement.rev, requirements: ['Amounts are signed integer cents.'] });
  await eventually(() => claude.contextChanges.some(change => change.through >= newer.rev));
  const delta = await claude.call('sync', { focus: [task.id], budget: 1700, since: capsule.rev });
  assert.ok(delta.invalidated.includes(contract.id));
  console.log('Selective replay delivered the changed contract:', delta.invalidated);
  const stale = await claude.call('status', { focus: task.id });
  assert.ok(stale.conflicts.some(item => item.type === 'stale'));
  console.log('Stale contract detected:', stale.conflicts[0].detail);
  await fixture.stop();
  const queued = await claude.call('publish', { ...task, kind: 'task', expected: plan.rev, summary: 'Daily report integrated.' });
  assert.equal(queued.queued, true);
  await fixture.start();
  await fixture.cli(fixture.bob, 'scan');
  const completed = await claude.call('status', { focus: task.id });
  assert.equal(completed.tasks[0].state, 'implemented');
  console.log('Offline publication replayed. Final state:', completed.tasks[0].state);
  if (process.argv.includes('--dashboard')) {
    console.log('Open the dashboard with this temporary session link:');
    console.log(await fixture.cli(fixture.alice, 'dashboard'));
    console.log('Press Enter or Ctrl+C to stop the demo.');
    process.stdin.resume();
    await new Promise(done => {
      process.stdin.once('data', done);
      process.stdin.once('end', done);
      process.once('SIGINT', done);
    });
    process.stdin.pause();
  }
} finally {
  await fixture.clean();
}
