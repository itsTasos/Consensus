import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getEncoding } from 'js-tiktoken';
import { createFixture, declaration, eventually, sleep } from './fixture.mjs';

const counter = getEncoding('cl100k_base');
const fixture = await createFixture({ eventInterval: 900 });
const lines = new Map();
const markdown = () => [...lines.values()].map(value => '## ' + value.id + '\n' + value.title + '\n' +
  (value.summary ?? '') + '\n' + (value.requirements ?? []).map(item => '- ' + item).join('\n')).join('\n\n') + '\n';
const percentile = (values, pct) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * pct) - 1];
const fmt = value => value.toFixed(1);
try {
  const [codex, claude] = await Promise.all([fixture.mcp(fixture.alice, 'codex'), fixture.mcp(fixture.bob, 'claude')]);
  const contract = declaration('contract/totals', 'Invoice totals', { kind: 'contract', requirements: ['Totals are cents.'] });
  const plan = declaration('task/invoice', 'Invoice API integration', { claims: ['src/ledger.ts'],
    edges: [{ to: contract.id, type: 'depends' }], requirements: ['Expose the total on invoice responses.'] });
  let version = (await codex.call('publish', contract)).rev;
  await claude.call('intent', plan);
  lines.set(contract.id, contract);
  lines.set(plan.id, plan);
  for (let index = 0; index < 60; index++) {
    const item = declaration('decision/notes-' + index, 'Documentation note ' + index, { kind: 'decision',
      summary: 'Review separate project material for accessibility, localization, navigation and product documentation.' });
    await codex.call('publish', item);
    lines.set(item.id, item);
  }
  const capsule = await claude.call('context', { focus: [plan.id], budget: 2600 });
  assert.equal(capsule.items.length, 2);
  const markdownTokens = counter.encode(markdown()).length;
  const meshTokens = counter.encode(JSON.stringify(capsule)).length;
  const path = join(fixture.base, 'shared-context.md');
  await writeFile(path, markdown());
  await sleep(250);
  const meshLatency = [];
  const markdownLatency = [];
  for (let index = 0; index < 12; index++) {
    const revised = { ...contract, requirements: ['Totals use integer cents, contract wave ' + (index + 1) + '.'] };
    const start = performance.now();
    const published = await codex.call('publish', { ...revised, expected: version });
    version = published.rev;
    const arrived = await eventually(() => claude.contextChanges.find(note => note.through >= version));
    meshLatency.push(arrived.receivedAt - start);
    lines.set(contract.id, revised);
    const mdStart = performance.now();
    let watcher;
    let timer;
    try {
      const detected = new Promise((done, fail) => {
        watcher = watch(path, () => done(performance.now() - mdStart));
        timer = setTimeout(() => fail(new Error('No local Markdown change notification.')), 2000);
      });
      await writeFile(path, markdown());
      markdownLatency.push(await detected);
    } finally { watcher?.close(); clearTimeout(timer); }
  }
  await codex.call('intent', declaration('task/overlap', 'Rewrite the same file', { claims: ['src/ledger.ts'] }));
  const conflicts = (await claude.call('status', { focus: plan.id })).conflicts;
  const detected = new Set(conflicts.map(conflict => conflict.type));
  const report = '# Consensus benchmark\n\n' +
    'Local run against two independent Git clones and the Codex and Claude Code MCP adapters. The fixture has 62 context records, with two relevant to the invoice task. ' +
    'Token counts use cl100k_base over the complete capsule JSON and an all-project shared Markdown document. The 12 latency samples measure publish request to recipient notification for Consensus and a local write to an OS file notification for Markdown.\n\n' +
    '| Measure | Consensus | Shared Markdown |\n|---|---:|---:|\n' +
    '| Context tokens | ' + meshTokens + ' | ' + markdownTokens + ' |\n' +
    '| Relevant records / returned records | 2 / ' + capsule.items.length + ' | 2 / ' + lines.size + ' |\n' +
    '| Delivery p50 | ' + fmt(percentile(meshLatency, .5)) + ' ms | ' + fmt(percentile(markdownLatency, .5)) + ' ms |\n' +
    '| Delivery p95 | ' + fmt(percentile(meshLatency, .95)) + ' ms | ' + fmt(percentile(markdownLatency, .95)) + ' ms |\n' +
    '| Fixture integration hazards undetected | ' + (2 - detected.size) + ' / 2 | 2 / 2 |\n\n' +
    'The hazards are an overlapping file claim and a downstream plan referencing an older contract revision. ' +
    'The Markdown baseline uses a shared local file watcher and raw document retrieval without automated conflict rules. ' +
    'These measurements cover transport and fixture detection on one host. They do not measure distributed file replication, live model behavior or downstream merge outcomes.\n';
  const destination = process.argv[2];
  if (destination) await writeFile(resolve(destination), report);
  console.log(report);
} finally {
  await fixture.clean();
}
