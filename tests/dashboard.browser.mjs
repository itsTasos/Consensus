import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { createFixture, declaration } from '../scripts/fixture.mjs';

test('dashboard shows live data and supports graph, task, activity and workspace actions', { timeout: 65000 }, async t => {
  const fixture = await createFixture();
  t.after(fixture.clean);
  const browser = await chromium.launch({ executablePath: process.env.CONSENSUS_CHROMIUM || undefined, args: ['--disable-gpu'] });
  t.after(() => browser.close());
  const errors = [];
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 1020 } });
  desktop.on('pageerror', error => errors.push(error.message));
  const [codex, claude] = await Promise.all([fixture.mcp(fixture.alice, 'codex'), fixture.mcp(fixture.bob, 'claude')]);
  await codex.call('publish', declaration('component/ledger', 'Ledger service', { kind: 'component' }));
  const contract = await codex.call('publish', declaration('contract/totals', 'Total v1', { kind: 'contract', requirements: ['Totals use integer cents.'] }));
  await claude.call('intent', declaration('task/report', 'Prepare daily report', { claims: ['src/report.ts'], edges: [{ type: 'depends', to: 'contract/totals' }] }));
  await codex.call('intent', declaration('task/display', 'Display the ledger total', { claims: ['src/report.ts'] }));
  await fixture.cli(fixture.alice, 'scan');
  await desktop.goto(await fixture.cli(fixture.alice, 'dashboard'));
  await expect(desktop).toHaveTitle('Consensus');
  await expect(desktop.getByRole('heading', { name: 'Workspace overview' })).toBeVisible();
  await expect(desktop.getByText('Live connection')).toBeVisible();
  await expect(desktop.getByText('Overlapping work')).toBeVisible();
  if (process.env.CONSENSUS_SCREENSHOTS) {
    await desktop.screenshot({ path: join(process.env.CONSENSUS_SCREENSHOTS, 'consensus-desktop.png'), fullPage: true });
  }
  await desktop.getByRole('button', { name: 'Knowledge graph', exact: true }).click();
  await desktop.getByLabel('Search graph').fill('total');
  await desktop.getByLabel('Inspect a graph entity').selectOption('contract/totals');
  await expect(desktop.getByText('Totals use integer cents.')).toBeVisible();
  await codex.call('publish', declaration('contract/totals', 'Total v2', {
    kind: 'contract', expected: contract.rev, requirements: ['Totals use signed integer cents.'],
  }));
  await expect(desktop.getByText('Totals use signed integer cents.')).toBeVisible({ timeout: 6000 });
  await desktop.getByRole('button', { name: 'Show revision history' }).click();
  await desktop.getByRole('button', { name: 'r' + contract.rev, exact: true }).click();
  await expect(desktop.getByText('Totals use integer cents.')).toBeVisible();
  await desktop.getByRole('button', { name: 'Tasks', exact: true }).click();
  await expect(desktop.getByText('Prepare daily report')).toBeVisible();
  await desktop.getByLabel('My tasks').check();
  await expect(desktop.getByText('Prepare daily report')).toHaveCount(0);
  await desktop.getByRole('button', { name: 'Activity', exact: true }).click();
  await expect(desktop.getByRole('heading', { name: 'Context efficiency' })).toBeVisible();
  await desktop.getByRole('button', { name: 'Workspace', exact: true }).click();
  await desktop.getByRole('button', { name: 'Create invitation' }).click();
  await expect(desktop.getByRole('textbox', { name: 'Join command' })).toHaveValue(/^consensus join cm1\./);
  await desktop.getByRole('button', { name: 'Revoke', exact: true }).first().click();
  await expect(desktop.getByText('Invitation revoked.')).toBeVisible();
  await desktop.getByLabel('Workspace name').fill('Ledger collaboration');
  await desktop.getByRole('button', { name: 'Save name' }).click();
  await expect(desktop.getByText('Workspace name saved.')).toBeVisible();
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 1 });
  await mobile.goto(await fixture.cli(fixture.alice, 'dashboard'));
  await expect(mobile.getByRole('heading', { name: 'Knowledge graph' })).toBeVisible();
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
  if (process.env.CONSENSUS_SCREENSHOTS) {
    await mobile.screenshot({ path: join(process.env.CONSENSUS_SCREENSHOTS, 'consensus-mobile.png'), fullPage: true });
  }
});
