import Fastify, { type FastifyRequest, type FastifyServerOptions } from 'fastify';
import websocket from '@fastify/websocket';
import rateLimit from '@fastify/rate-limit';
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z, ZodError } from 'zod';
import { compile, findConflicts } from '../core/graph.js';
import {
  authInput, id, MeshError, mutation, presenceInput, revision, selector, teamName, tokens, type Identity,
} from '../core/model.js';
import { openDatabase } from './db.js';
import { registerOperations } from './operations.js';
import { Store, workspaceCapacity } from './store.js';

const code = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const uid = z.string().uuid();
const maxRevision = Number.MAX_SAFE_INTEGER;
const roots = z.array(id).max(40);
const streamRequest = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribe'), token: code, after: revision, focus: roots.default([]), dashboard: z.boolean().default(false) }).strict(),
  z.object({ type: z.literal('ack'), through: revision }).strict(),
]);
const exploreQuery = z.object({
  id: id.optional(), query: z.string().trim().max(180).optional(), at: z.coerce.number().int().min(0).max(maxRevision).optional(),
  before: z.coerce.number().int().min(1).max(maxRevision).default(maxRevision),
  limit: z.coerce.number().int().min(1).max(50).default(15),
  offset: z.coerce.number().int().min(0).max(10000).default(0),
}).strict();

export async function createApp(options: {
  database?: string; provisionKey?: string; publicOrigin?: string; dashboard?: boolean;
  eventInterval?: number; logger?: FastifyServerOptions['logger']; trustProxy?: FastifyServerOptions['trustProxy'];
  metricsToken?: string; maxSockets?: number; httpLimit?: number;
} = {}) {
  const db = await openDatabase(options.database);
  const store = new Store(db, options.provisionKey);
  const app = Fastify({ logger: options.logger ?? false, logController: new Fastify.LogController({ disableRequestLogging: true }),
    trustProxy: options.trustProxy ?? false, bodyLimit: 196608, requestTimeout: 15000 });
  const dashboardPath = fileURLToPath(new URL('../dashboard/', import.meta.url));
  const sockets = new Set<import('ws').WebSocket>();
  const wake = new Map<string, Set<() => Promise<void>>>();
  app.addHook('preClose', async () => { for (const socket of sockets) socket.terminate(); });
  let pruning: Promise<void> | undefined;
  const cleanup = setInterval(() => {
    pruning ??= store.pruneExpired().catch(() => app.log.warn('Expired records could not be cleaned up'))
      .finally(() => { pruning = undefined; });
  }, 3600000);
  cleanup.unref();
  app.addHook('onClose', async () => { clearInterval(cleanup); await pruning; await db.close(); });
  await app.register(rateLimit, { global: true, max: options.httpLimit ?? 1200, timeWindow: '1 minute' });
  await app.register(websocket, { options: { maxPayload: 16384, perMessageDeflate: false } });
  registerOperations(app, db, options.metricsToken, () => sockets.size);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('referrer-policy', 'no-referrer').header('x-content-type-options', 'nosniff')
      .header('x-frame-options', 'DENY')
      .header('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (request.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
    let host: string;
    try { host = new URL('http://' + request.headers.host).hostname; }
    catch { throw new MeshError(400, 'bad_host', 'Invalid host header.'); }
    if (!options.publicOrigin && !['127.0.0.1', 'localhost', '[::1]'].includes(host)) {
      throw new MeshError(403, 'bad_host', 'This server accepts local requests only.');
    }
    if (request.headers.origin) {
      const allowed = options.publicOrigin ?? ('http://' + request.headers.host);
      if (request.headers.origin !== allowed) throw new MeshError(403, 'bad_origin', 'Origin is outside this workspace server.');
    }
  });
  const index = join(dashboardPath, 'index.html');
  if (options.dashboard !== false && existsSync(index)) {
    app.get('/', async (_, reply) => reply.type('text/html; charset=utf-8').header('cache-control', 'no-cache')
      .send(createReadStream(index)));
    const assets = join(dashboardPath, 'assets');
    for (const asset of readdirSync(assets, { withFileTypes: true })) {
      if (!asset.isFile() || !/^[\w-]+\.(js|css)$/.test(asset.name)) continue;
      const type = asset.name.endsWith('.js') ? 'text/javascript' : 'text/css';
      app.get('/assets/' + asset.name, async (_, reply) => reply.type(type + '; charset=utf-8')
        .header('cache-control', 'public, max-age=31536000, immutable').send(createReadStream(join(assets, asset.name))));
    }
  }
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof MeshError) {
      return reply.code(error.status).send({ code: error.code, message: error.message, details: error.details });
    }
    if (error instanceof ZodError) {
      return reply.code(422).send({ code: 'validation', message: error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; ').slice(0, 480) });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ code: 'request_rejected', message: status === 429 ? 'Request limit exceeded.' : 'Request rejected.' });
    }
    request.log.error({ name: error instanceof Error ? error.name : 'Error' }, 'Request failed');
    return reply.code(500).send({ code: 'server_error', message: 'The workspace could not process this request.' });
  });

  const bearer = (request: FastifyRequest) => request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1] ?? '';
  const auth = (request: FastifyRequest) => store.authenticate(bearer(request));
  const protection = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  app.post('/api/workspaces', protection, async request => {
    const body = authInput.extend({ workspace: teamName }).strict().parse(request.body);
    const provision = request.headers['x-consensus-provision'] ?? request.headers['x-contextmesh-provision'];
    return store.createWorkspace(body.workspace, body, typeof provision === 'string' ? provision : undefined);
  });
  app.post('/api/join', protection, async request => {
    const body = authInput.extend({ code }).strict().parse(request.body);
    return store.join(body.code, body);
  });
  app.post('/api/session', async request => store.session(await auth(request), bearer(request),
    z.object({ scope: z.enum(['dashboard', 'agent']) }).strict().parse(request.body).scope));
  app.post('/api/owner/recovery-code', protection, async request => store.issueRecovery(await auth(request), bearer(request)));
  app.post('/api/owner/recover', protection, async request => {
    const body = z.object({ workspace: uid, code, repository: authInput.shape.repository, agent: presenceInput.shape.agent }).strict().parse(request.body);
    return store.recoverOwner(body.workspace, body.code, body.repository, body.agent);
  });
  app.get('/api/access-audit', async request => store.accessAudit(await auth(request)));
  app.get('/api/me', async request => auth(request));
  app.get('/api/diagnostics', async request => {
    const identity = await auth(request);
    const workspace = await store.workspace(identity.workspace);
    return { workspace: workspace.name, revision: Number(workspace.head), role: identity.role,
      entities: await store.entityCount(workspace.id), capacity: workspaceCapacity };
  });
  app.patch('/api/workspace', async request => store.rename(await auth(request),
    z.object({ name: teamName }).strict().parse(request.body).name));
  app.get('/api/invites', async request => store.invites(await auth(request)));
  app.post('/api/invites', async request => {
    const input = z.object({
      role: z.enum(['member', 'viewer']).default('member'), hours: z.number().int().min(1).max(168).default(24),
      uses: z.number().int().min(1).max(25).default(1),
    }).strict().parse(request.body);
    return store.createInvite(await auth(request), input.role, input.hours, input.uses);
  });
  app.delete('/api/invites/:id', async request => store.revokeInvite(await auth(request), uid.parse((request.params as { id: string }).id)));
  app.delete('/api/members/:id', async request => store.revokeMember(await auth(request), uid.parse((request.params as { id: string }).id)));
  app.post('/api/presence', async request => {
    const identity = await auth(request);
    if (identity.scope === 'dashboard') throw new MeshError(403, 'forbidden', 'Use an agent or device credential.');
    return store.touch(identity, presenceInput.parse(request.body).agent);
  });
  app.post('/api/events', async request => {
    const identity = await auth(request);
    const committed = await store.mutate(identity, mutation.parse(request.body));
    for (const pump of wake.get(identity.workspace) ?? []) void pump();
    return committed;
  });
  app.post('/api/replay', async request => {
    const input = z.object({ after: revision, focus: roots.default([]) }).strict().parse(request.body);
    return store.replay((await auth(request)).workspace, input.after, input.focus);
  });
  app.post('/api/context', async request => {
    const identity = await auth(request);
    const selection = selector.parse(request.body);
    const start = performance.now();
    const rev = Number((await store.workspace(identity.workspace)).head);
    if (selection.since !== undefined && selection.since > rev) {
      throw new MeshError(409, 'cursor_ahead', 'Context revision is ahead of the workspace.', { head: rev });
    }
    const nodes = await store.graph(identity.workspace, rev);
    const previous = selection.since === undefined ? undefined : await store.graph(identity.workspace, selection.since);
    const capsule = compile(nodes, selection, rev, previous);
    await store.recordUsage(identity.workspace, capsule.budgetUsed, tokens(nodes.filter(node => node.state !== 'archived')),
      capsule.omitted.entities + capsule.omitted.invalidated + capsule.omitted.conflicts, performance.now() - start);
    return capsule;
  });
  app.get('/api/explore', async request => {
    const identity = await auth(request);
    const filters = exploreQuery.parse(request.query);
    if (filters.id) {
      const history = await store.history(identity.workspace, filters.id, Math.min(filters.before, (filters.at ?? maxRevision - 1) + 1), filters.limit + 1);
      if (!history.length && filters.before === maxRevision && filters.at === undefined) {
        throw new MeshError(404, 'entity_missing', 'Entity not found.');
      }
      return { untrusted: true, history: history.slice(0, filters.limit), next: history.length > filters.limit ? history[filters.limit - 1].revision : null };
    }
    const query = filters.query?.toLowerCase();
    const matches = (await store.graph(identity.workspace, filters.at)).filter(node =>
      (filters.at !== undefined || node.state !== 'archived') && (!query || [node.id, node.title, node.summary].join(' ').toLowerCase().includes(query)));
    return { untrusted: true, entities: matches.slice(filters.offset, filters.offset + filters.limit),
      next: matches.length > filters.offset + filters.limit ? filters.offset + filters.limit : null };
  });
  app.get('/api/status', async request => {
    const identity = await auth(request);
    const { focus } = z.object({ focus: id.optional() }).strict().parse(request.query);
    const rev = Number((await store.workspace(identity.workspace)).head);
    const nodes = await store.graph(identity.workspace, rev);
    const tasks = nodes.filter(node => node.kind === 'task' && node.state !== 'archived' &&
      (focus ? node.id === focus : node.owner === identity.id)).slice(0, 20)
      .map(({ id, title, owner, state, revision, edges }) => ({ id, title, owner, state, revision, edges }));
    const scope = focus ? [focus] : tasks.map(task => task.id);
    return { rev, tasks, conflicts: scope.length ? findConflicts(nodes, scope).slice(0, 12) : [] };
  });
  app.get('/api/dashboard', async request => {
    const identity = await auth(request);
    if (identity.scope === 'agent') throw new MeshError(403, 'forbidden', 'Use a dashboard session.');
    const workspace = await store.workspace(identity.workspace);
    const rev = Number(workspace.head);
    const [graph, members, activity, analytics] = await Promise.all([
      store.graph(identity.workspace, rev), store.members(identity.workspace), store.recent(identity.workspace), store.analytics(identity.workspace),
    ]);
    const entities = graph.filter(node => node.state !== 'archived');
    return { workspace: { id: workspace.id, name: workspace.name, rev }, me: identity.id, role: identity.role,
      entities, members, activity, analytics, conflicts: findConflicts(graph).slice(0, 100) };
  });

  app.get('/api/stream', { websocket: true }, socket => {
    if (sockets.size >= (options.maxSockets ?? 100)) { socket.close(1013, 'Server connection limit reached'); return; }
    sockets.add(socket);
    let member: Identity | undefined;
    let token: string;
    let focus: string[] = [];
    let dashboard = false;
    let checking = false;
    let pendingAt = 0;
    let cursor = 0;
    let outstanding: number | undefined;
    let busy = false;
    let authAt = Date.now();
    const send = (value: unknown) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(value)); };
    const pump = async () => {
      if (!member || busy || outstanding !== undefined || socket.readyState !== socket.OPEN) return;
      busy = true;
      try {
        if (Date.now() - authAt > 5000) {
          member = await store.authenticate(token);
          authAt = Date.now();
        }
        const batch = await store.replay(member.workspace, cursor, focus, dashboard ? 24 : 12);
        if (batch.through === cursor) return;
        if (!batch.events.length) {
          cursor = batch.through;
          return;
        }
        outstanding = batch.through;
        pendingAt = Date.now();
        send({ type: 'events', ...batch, events: dashboard ?
          batch.events.map(({ rev, at, op }) => ({ rev, at, op })) : batch.events });
      } catch (error) {
        send({ type: 'error', code: error instanceof MeshError ? error.code : 'stream_error' });
        socket.close(error instanceof MeshError ? 1008 : 1011);
      } finally {
        busy = false;
      }
    };
    const startTimeout = setTimeout(() => { if (!member) socket.close(1008, 'Authentication required'); }, 5000);
    const interval = setInterval(() => {
      if (outstanding !== undefined && Date.now() - pendingAt > 25000) socket.close(1008, 'Acknowledgement overdue');
      else void pump();
    }, options.eventInterval ?? 900);
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      sockets.delete(socket);
      clearInterval(interval);
      clearTimeout(startTimeout);
      if (member) {
        const registered = wake.get(member.workspace);
        registered?.delete(pump);
        if (registered?.size === 0) wake.delete(member.workspace);
      }
    });
    socket.on('message', (payload, binary) => {
      void (async () => {
        try {
          if (binary) throw new Error('Expected JSON');
          const message = streamRequest.parse(JSON.parse(payload.toString()));
          if (message.type === 'subscribe') {
            if (checking || member) throw new Error('Already authenticated');
            checking = true;
            token = message.token;
            member = await store.authenticate(token);
            if (socket.readyState !== socket.OPEN) return;
            if (message.dashboard && member.scope === 'agent') throw new Error('Dashboard credential required');
            if (!message.dashboard && (!message.focus.length || member.scope === 'dashboard')) {
              throw new Error('A focused device or agent subscription is required');
            }
            dashboard = message.dashboard;
            focus = message.focus;
            cursor = message.after;
            const registered = wake.get(member.workspace) ?? new Set();
            registered.add(pump);
            wake.set(member.workspace, registered);
            send({ type: 'ready', after: cursor });
          } else {
            if (!member || message.through !== outstanding) throw new Error('Invalid acknowledgement');
            cursor = message.through;
            outstanding = undefined;
          }
          await pump();
        } catch {
          send({ type: 'error', code: 'stream_rejected' });
          socket.close(1008);
        }
      })();
    });
  });
  return app;
}
