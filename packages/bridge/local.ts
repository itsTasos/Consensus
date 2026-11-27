import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hash, type Agent, type Credential, type MeshEvent, type Mutation } from '../core/model.js';

export const setting = (name: string) => process.env['CONSENSUS_' + name] ?? process.env['CONTEXTMESH_' + name];
export function localHome() {
  const override = setting('HOME');
  if (override) return resolve(override);
  const current = join(homedir(), '.consensus');
  const previous = join(homedir(), '.contextmesh');
  return !existsSync(current) && existsSync(previous) ? previous : current;
}
export type Enrollment = Credential & { server: string; agent: Agent };
type Pending = { key: string; body: string; failure: string | null };
type Cached = { data: unknown; at: string; generation: number };

export class Local {
  private db: DatabaseSync;
  constructor(root: string) {
    const directory = join(localHome(), 'repositories', hash(process.platform === 'win32' ?
      root.toLowerCase() : root).slice(0, 32));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, 'mesh.sqlite'));
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;" +
      'CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS outbox(key TEXT UNIQUE,body TEXT NOT NULL,failure TEXT);' +
      'CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,blob TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS events(rev INTEGER PRIMARY KEY,body TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS cache(key TEXT PRIMARY KEY,value TEXT NOT NULL,at TEXT NOT NULL,generation INTEGER NOT NULL);');
  }
  get<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key=?').get(key);
    return row ? JSON.parse(String(row.value)) as T : undefined;
  }
  set(key: string, value: unknown) {
    this.db.prepare('INSERT INTO kv VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
  }
  identity() { return this.get<Enrollment>('identity'); }
  focus() { return this.get<string[]>('focus') ?? []; }
  private transaction<T>(fn: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  queue(input: Mutation) {
    this.db.prepare('INSERT INTO outbox(key,body) VALUES(?,?) ON CONFLICT(key) DO NOTHING').run(input.key, JSON.stringify(input));
  }
  pending() { return this.db.prepare('SELECT key,body,failure FROM outbox ORDER BY rowid').all() as unknown as Pending[]; }
  done(key: string) { this.db.prepare('DELETE FROM outbox WHERE key=?').run(key); }
  fail(key: string, reason: string) { this.db.prepare('UPDATE outbox SET failure=? WHERE key=?').run(reason, key); }
  cache(key: string, data: unknown, generation = this.get<number>('generation') ?? 0) {
    this.db.prepare('INSERT INTO cache VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,at=excluded.at,generation=excluded.generation')
      .run(key, JSON.stringify(data), new Date().toISOString(), generation);
    this.db.exec('DELETE FROM cache WHERE key IN (SELECT key FROM cache ORDER BY at DESC LIMIT -1 OFFSET 150)');
  }
  cached(key: string): Cached | undefined {
    const row = this.db.prepare('SELECT value,at,generation FROM cache WHERE key=?').get(key);
    return row && { data: JSON.parse(String(row.value)), at: String(row.at), generation: Number(row.generation) };
  }
  record(scope: string, events: MeshEvent[], cursor: number) {
    this.transaction(() => {
      const insert = this.db.prepare('INSERT OR IGNORE INTO events VALUES(?,?)');
      const original = this.get<number>('cursor:' + scope) ?? 0;
      for (const event of events) insert.run(event.rev, JSON.stringify(event));
      if (events.some(event => event.rev > original)) this.set('generation', (this.get<number>('generation') ?? 0) + 1);
      this.set('cursor:' + scope, Math.max(original, cursor));
      this.db.exec('DELETE FROM events WHERE rev IN (SELECT rev FROM events ORDER BY rev DESC LIMIT -1 OFFSET 500)');
    });
  }
  files() {
    return new Map(this.db.prepare('SELECT path,blob FROM files').all().map(row => [String(row.path), String(row.blob)]));
  }
  stage(last: string | undefined, head: string, files: Map<string, string>, events: Mutation[]) {
    return this.transaction(() => {
      if (this.get<string>('gitHead') !== last) return false;
      for (const event of events) this.queue(event);
      const existing = this.files();
      const remove = this.db.prepare('DELETE FROM files WHERE path=?');
      for (const path of existing.keys()) if (!files.has(path)) remove.run(path);
      const write = this.db.prepare('INSERT INTO files VALUES(?,?) ON CONFLICT(path) DO UPDATE SET blob=excluded.blob');
      for (const [path, blob] of files) if (existing.get(path) !== blob) write.run(path, blob);
      this.set('gitHead', head);
      return true;
    });
  }
  close() { this.db.close(); }
}
