import WebSocket from 'ws';
import { hash, MeshError, type Agent, type MeshEvent, type Mutation } from '../core/model.js';
import type { Enrollment, Local } from './local.js';

export function serverUrl(value: string) {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!loopback || url.protocol !== 'http:') && url.protocol !== 'https:') {
    throw new Error('Remote Consensus servers require an HTTPS origin.');
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Supply a Consensus server origin without credentials or a path.');
  }
  return url.origin;
}

export async function request<T>(server: string, path: string, options: {
  token?: string; method?: string; payload?: unknown; provision?: string;
} = {}): Promise<T> {
  const { token, method, payload, provision } = options;
  let response: Response;
  try {
    response = await fetch(serverUrl(server) + '/api/' + path, {
      method: method ?? (payload === undefined ? 'GET' : 'POST'), redirect: 'error', signal: AbortSignal.timeout(3500),
      headers: {
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        ...(provision ? { 'x-consensus-provision': provision, 'x-contextmesh-provision': provision } : {}),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  } catch {
    throw new MeshError(0, 'offline', 'The Consensus server is unreachable.');
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new MeshError(response.status, body?.code ?? 'http_error', body?.message ?? 'The server rejected the request.', body?.details);
  if (body === null) throw new MeshError(502, 'invalid_response', 'The server returned invalid data.');
  return body as T;
}
export const transient = (error: unknown) => error instanceof MeshError && (error.status === 0 || error.status >= 500 || error.status === 429);
const scopeKey = (focus: string[]) => hash(JSON.stringify([...new Set(focus)].sort())).slice(0, 24);
type Batch = { events: MeshEvent[]; through: number; more: boolean };

export class Bridge {
  private flushInFlight?: ReturnType<Bridge['drain']>;
  private agentSession?: Promise<{ token: string; expires: number }>;
  constructor(public local: Local, public enrollment: Enrollment, private asAgent?: Agent) {}
  private async credential() {
    if (!this.asAgent) return this.enrollment.token;
    const active = this.agentSession;
    if (active) {
      const session = await active;
      if (session.expires > Date.now()) return session.token;
      if (this.agentSession === active) this.agentSession = undefined;
    }
    this.agentSession ??= request<{ token: string; expiresIn: number }>(this.enrollment.server, 'session', {
      token: this.enrollment.token, payload: { scope: 'agent' },
    }).then(({ token, expiresIn }) => ({ token, expires: Date.now() + (expiresIn - 30) * 1000 }))
      .catch(error => { this.agentSession = undefined; throw error; });
    return (await this.agentSession).token;
  }
  async call<T>(path: string, payload?: unknown) {
    return request<T>(this.enrollment.server, path, { token: await this.credential(), payload });
  }
  async cacheable(path: string, payload?: unknown) {
    const key = hash(path + JSON.stringify(payload ?? null));
    const generation = this.local.get<number>('generation') ?? 0;
    try {
      const result = await this.call(path, payload);
      this.local.cache(key, result, generation);
      return result;
    } catch (error) {
      if (!transient(error)) throw error;
      const cached = this.local.cached(key);
      if (!cached) throw error;
      return { offline: true, stale: true, cachedAt: cached.at, data: cached.data };
    }
  }
  async presence() {
    return this.call('presence', { agent: this.asAgent ?? this.enrollment.agent });
  }
  async submit(input: Mutation) {
    this.local.queue(input);
    try {
      const event = await this.call<MeshEvent>('events', input);
      this.local.done(input.key);
      return { rev: event.rev, ids: event.entities.map(entity => entity.id) };
    } catch (error) {
      if (transient(error)) return { queued: true, key: input.key };
      this.local.fail(input.key, error instanceof Error ? error.message : 'Mutation rejected');
      throw error;
    }
  }
  flush() {
    this.flushInFlight ??= this.drain().finally(() => { this.flushInFlight = undefined; });
    return this.flushInFlight;
  }
  private async drain() {
    let sent = 0;
    for (const row of this.local.pending()) {
      if (row.failure) continue;
      const body = JSON.parse(row.body) as Mutation;
      if (body.op === 'observe' && this.asAgent) continue;
      try {
        await this.call('events', body);
        this.local.done(row.key);
        sent++;
      } catch (error) {
        if (transient(error)) return { sent, offline: true };
        if (error instanceof MeshError && error.status === 401) throw error;
        this.local.fail(row.key, error instanceof Error ? error.message : 'Mutation rejected');
      }
    }
    return { sent, offline: false };
  }
  stream(focus: string[], notify: (batch: Batch) => void = () => {}) {
    let stopped = false;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let backoff = 400;
    const scope = scopeKey(focus);
    const connect = async () => {
      if (stopped || !focus.length) return;
      const reconnect = () => {
        if (stopped || retry) return;
        retry = setTimeout(() => { retry = undefined; void connect(); }, backoff);
        retry.unref();
        backoff = Math.min(backoff * 2, 15000);
      };
      try {
        const token = await this.credential();
        if (stopped) return;
        const origin = serverUrl(this.enrollment.server);
        const endpoint = origin.replace(/^http/, 'ws') + '/api/stream';
        const client = new WebSocket(endpoint, { handshakeTimeout: 3500, maxPayload: 4 * 1024 * 1024 });
        socket = client;
        client.on('open', () => client.send(JSON.stringify({ type: 'subscribe', token, focus,
          after: this.local.get<number>('cursor:' + scope) ?? 0 })));
        client.on('message', raw => {
          try {
            const message = JSON.parse(raw.toString());
            if (message.type === 'ready') backoff = 400;
            if (message.type === 'events') {
              this.local.record(scope, message.events, message.through);
              client.send(JSON.stringify({ type: 'ack', through: message.through }));
              if (message.events.length) notify(message);
            } else if (message.code === 'cursor_ahead') {
              this.local.set('cursor:' + scope, 0);
            }
          } catch { client.terminate(); }
        });
        client.on('error', () => {});
        client.once('close', reconnect);
      } catch { reconnect(); }
    };
    void connect();
    return () => { stopped = true; clearTimeout(retry); socket?.terminate(); };
  }
}
