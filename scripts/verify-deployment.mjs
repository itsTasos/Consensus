import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { request, serverUrl } from '../dist/bridge/client.js';

const origin = serverUrl(process.env.CONSENSUS_SMOKE_URL ?? '');
const provision = process.env.CONSENSUS_PROVISION_KEY;
if (!provision || !origin.startsWith('https:')) throw new Error('Set a staging HTTPS origin and provisioning key.');
assert.equal((await fetch(origin + '/ready', { signal: AbortSignal.timeout(5000) })).status, 200);
const dashboard = await fetch(origin + '/', { signal: AbortSignal.timeout(5000) });
assert.equal(dashboard.status, 200);
assert.match(await dashboard.text(), /<title>Consensus<\/title>/);

const profile = { repository: 'a'.repeat(64), name: 'Deployment smoke', agent: 'generic' };
const owner = await request(origin, 'workspaces', { provision, payload: { ...profile, workspace: 'Deployment smoke ' + randomUUID() } });
const { code } = await request(origin, 'invites', { token: owner.token, payload: {} });
const member = await request(origin, 'join', { payload: { ...profile, code, name: 'Second client' } });
const session = await request(origin, 'session', { token: owner.token, payload: { scope: 'dashboard' } });
const signal = AbortSignal.timeout(12000);
const socket = new WebSocket(origin.replace(/^https:/, 'wss:') + '/api/stream', { origin, handshakeTimeout: 5000 });
try {
  await once(socket, 'open', { signal });
  const message = once(socket, 'message', { signal });
  socket.send(JSON.stringify({ type: 'subscribe', token: session.token, after: 0, dashboard: true }));
  assert.equal(JSON.parse((await message)[0]).type, 'ready');
  const [[raw], written] = await Promise.all([
    once(socket, 'message', { signal }),
    request(origin, 'events', { token: member.token, payload: {
      op: 'declare', key: randomUUID(), expected: 0,
      entity: { id: 'task/deployment-smoke', kind: 'task', title: 'Verify HTTPS event delivery', state: 'planned' },
    } }),
  ]);
  const batch = JSON.parse(raw);
  assert.equal(batch.type, 'events');
  assert.equal(batch.through, written.rev);
  socket.send(JSON.stringify({ type: 'ack', through: batch.through }));
  const snapshot = await request(origin, 'dashboard', { token: session.token });
  assert.equal(snapshot.workspace.rev, written.rev);
  assert.equal(snapshot.members.length, 2);
  console.log('HTTPS enrollment, dashboard and WebSocket delivery verified.');
} finally { socket.close(); }
