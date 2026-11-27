import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

export interface Queryable {
  rows<T>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Database extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const schema = [
  `CREATE TABLE IF NOT EXISTS workspaces (
    id text PRIMARY KEY, name text NOT NULL, repository text NOT NULL, head bigint NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS members (
    id text PRIMARY KEY, workspace text NOT NULL REFERENCES workspaces(id), name text NOT NULL,
    role text NOT NULL, agent text NOT NULL, last_seen timestamptz, revoked timestamptz
  )`,
  `CREATE TABLE IF NOT EXISTS credentials (
    digest text PRIMARY KEY, member text NOT NULL REFERENCES members(id), scope text NOT NULL,
    expires timestamptz NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS invites (
    digest text PRIMARY KEY, workspace text NOT NULL REFERENCES workspaces(id), handle text NOT NULL UNIQUE,
    role text NOT NULL, expires timestamptz NOT NULL, remaining int NOT NULL, revoked boolean NOT NULL DEFAULT false
  )`,
  `CREATE TABLE IF NOT EXISTS events (
    workspace text NOT NULL REFERENCES workspaces(id), rev bigint NOT NULL, actor text NOT NULL,
    event_key uuid NOT NULL, request_hash text NOT NULL, subjects text[] NOT NULL, payload jsonb NOT NULL,
    PRIMARY KEY(workspace, rev), UNIQUE(workspace, actor, event_key)
  )`,
  `CREATE INDEX IF NOT EXISTS events_subjects ON events USING gin(subjects)`,
  `CREATE TABLE IF NOT EXISTS entities (
    workspace text NOT NULL REFERENCES workspaces(id), id text NOT NULL, rev bigint NOT NULL, record jsonb NOT NULL,
    PRIMARY KEY(workspace,id)
  )`,
  `CREATE TABLE IF NOT EXISTS versions (
    workspace text NOT NULL REFERENCES workspaces(id), id text NOT NULL, rev bigint NOT NULL, record jsonb NOT NULL,
    PRIMARY KEY(workspace,id,rev)
  )`,
  `CREATE TABLE IF NOT EXISTS usage_metrics (
    workspace text NOT NULL REFERENCES workspaces(id), at timestamptz NOT NULL DEFAULT now(),
    budget_units int NOT NULL, full_units int NOT NULL, omitted int NOT NULL, latency_ms real NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS usage_recent ON usage_metrics(workspace, at DESC)`,
];

export async function openDatabase(location?: string): Promise<Database> {
  let db: Database;
  if (location?.startsWith('postgres://') || location?.startsWith('postgresql://')) {
    const pool = new pg.Pool({ connectionString: location, max: 12, connectionTimeoutMillis: 5000 });
    pool.on('error', (error) => console.error('PostgreSQL idle connection error:', error.message));
    db = {
      async rows<T>(sql: string, params?: unknown[]) { return (await pool.query(sql, params)).rows as T[]; },
      async transaction<T>(fn: (tx: Queryable) => Promise<T>) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn({
            async rows<R>(sql: string, params?: unknown[]) { return (await client.query(sql, params)).rows as R[]; },
          });
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  } else {
    const embedded = await PGlite.create(location ?? 'memory://');
    db = {
      async rows<T>(sql: string, params?: unknown[]) { return (await embedded.query<T>(sql, params)).rows; },
      transaction: fn => embedded.transaction(tx => fn({
        async rows<T>(sql: string, params?: unknown[]) { return (await tx.query<T>(sql, params)).rows; },
      })),
      close: () => embedded.close(),
    };
  }
  try {
    await db.transaction(async tx => {
      // A transaction-scoped advisory lock serializes first boot across PostgreSQL instances.
      if (location?.startsWith('postgres')) await tx.rows('SELECT pg_advisory_xact_lock(8864071)');
      for (const statement of schema) await tx.rows(statement);
    });
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
