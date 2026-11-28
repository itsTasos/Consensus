import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

export interface Queryable {
  rows<T>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Database extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// These statements also adopt databases created before migrations were recorded.
const initialSchema = [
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

const migrations = [initialSchema, [
  `CREATE TABLE IF NOT EXISTS owner_recovery (
    workspace text PRIMARY KEY REFERENCES workspaces(id),
    member text NOT NULL REFERENCES members(id), digest text NOT NULL UNIQUE
  )`,
  `CREATE TABLE IF NOT EXISTS access_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace text NOT NULL REFERENCES workspaces(id), actor text NOT NULL,
    action text NOT NULL, target text, at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS access_audit_workspace ON access_audit(workspace, id DESC)`,
  `CREATE INDEX IF NOT EXISTS credentials_member ON credentials(member)`,
  `CREATE INDEX IF NOT EXISTS credentials_expires ON credentials(expires)`,
  `CREATE INDEX IF NOT EXISTS invites_expires ON invites(expires)`,
  `CREATE INDEX IF NOT EXISTS usage_expires ON usage_metrics(at)`,
]];

export async function openDatabase(location?: string): Promise<Database> {
  let db: Database;
  if (location?.startsWith('postgres://') || location?.startsWith('postgresql://')) {
    const pool = new pg.Pool({ connectionString: location, max: 12, connectionTimeoutMillis: 3000,
      statement_timeout: 10000, idle_in_transaction_session_timeout: 20000 });
    pool.on('error', (error) => console.error(JSON.stringify({ level: 'error', message: 'PostgreSQL idle connection error', code: (error as { code?: string }).code })));
    db = {
      async rows<T>(sql: string, params?: unknown[]) { return (await pool.query(sql, params)).rows as T[]; },
      async transaction<T>(fn: (tx: Queryable) => Promise<T>) {
        const client = await pool.connect();
        let discard: Error | undefined;
        try {
          await client.query('BEGIN');
          const result = await fn({
            async rows<R>(sql: string, params?: unknown[]) { return (await client.query(sql, params)).rows as R[]; },
          });
          await client.query('COMMIT');
          return result;
        } catch (error) {
          try { await client.query('ROLLBACK'); }
          catch (rollbackError) { discard = rollbackError as Error; }
          throw error;
        } finally { client.release(discard); }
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
      // A transaction-scoped advisory lock serializes migrations across server instances.
      if (location?.startsWith('postgres')) await tx.rows('SELECT pg_advisory_xact_lock(8864071)');
      await tx.rows('CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      const applied = await tx.rows<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version');
      if (applied.length > migrations.length) throw new Error('Database schema is newer than this Consensus release.');
      if (applied.some(({ version }, index) => version !== index + 1)) throw new Error('Database migration history is incomplete.');
      for (const [index, statements] of migrations.entries()) {
        if (index < applied.length) continue;
        for (const statement of statements) await tx.rows(statement);
        await tx.rows('INSERT INTO schema_migrations(version) VALUES($1)', [index + 1]);
      }
    });
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
