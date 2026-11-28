import { timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import { hash } from '../core/model.js';
import type { Database } from './db.js';

export function registerOperations(app: FastifyInstance, db: Database, metricsToken: string | undefined, socketCount: () => number) {
  app.get('/health', async () => ({ status: 'ok', service: 'Consensus' }));
  let probe: Promise<boolean> | undefined;
  app.get('/ready', async (_request, reply) => {
    probe ??= db.rows('SELECT 1').then(() => true, () => false).finally(() => { probe = undefined; });
    const ready = await Promise.race([probe, delay(1500, false, { ref: false })]);
    return reply.code(ready ? 200 : 503).header('cache-control', 'no-store')
      .send({ status: ready ? 'ready' : 'unavailable', service: 'Consensus' });
  });

  const totals = new Map<string, { requests: number; seconds: number }>();
  const buckets = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 3];
  const contextBuckets = buckets.map(() => 0);
  let contextCount = 0;
  let contextSeconds = 0;
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    const status = reply.statusCode;
    request.log.info({ route, method: request.method, status, elapsedMs: reply.elapsedTime }, 'request completed');
    if (!metricsToken || route === '/metrics' || route === '/health' || route === '/ready') return;
    const labels = `method="${request.method}",route="${route}",status="${Math.floor(status / 100)}xx"`;
    const counter = totals.get(labels) ?? { requests: 0, seconds: 0 };
    const seconds = reply.elapsedTime / 1000;
    counter.requests++;
    counter.seconds += seconds;
    totals.set(labels, counter);
    if (route === '/api/context') {
      contextCount++;
      contextSeconds += seconds;
      for (const [index, bound] of buckets.entries()) if (seconds <= bound) contextBuckets[index]++;
    }
  });

  if (!metricsToken) return;
  const expected = Buffer.from(hash('Bearer ' + metricsToken));
  app.get('/metrics', async (request, reply) => {
    if (!timingSafeEqual(expected, Buffer.from(hash(request.headers.authorization ?? '')))) {
      return reply.code(401).send({ code: 'bad_credential', message: 'Use the configured metrics credential.' });
    }
    const output = [
      '# TYPE consensus_http_requests_total counter',
      ...[...totals].map(([labels, value]) => `consensus_http_requests_total{${labels}} ${value.requests}`),
      '# TYPE consensus_http_request_seconds_total counter',
      ...[...totals].map(([labels, value]) => `consensus_http_request_seconds_total{${labels}} ${value.seconds}`),
      '# TYPE consensus_websocket_connections gauge',
      `consensus_websocket_connections ${socketCount()}`,
      '# TYPE consensus_context_duration_seconds histogram',
      ...buckets.map((bound, index) => `consensus_context_duration_seconds_bucket{le="${bound}"} ${contextBuckets[index]}`),
      `consensus_context_duration_seconds_bucket{le="+Inf"} ${contextCount}`,
      `consensus_context_duration_seconds_count ${contextCount}`,
      `consensus_context_duration_seconds_sum ${contextSeconds}`,
    ];
    return reply.type('text/plain; version=0.0.4; charset=utf-8').header('cache-control', 'no-store').send(output.join('\n') + '\n');
  });
}
