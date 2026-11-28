import { randomUUID, timingSafeEqual } from 'node:crypto';
import { affected, asGraph } from '../core/graph.js';
import {
  hash, MeshError, order, randomToken, type Agent, type Credential, type Entity, type Identity,
  type MeshEvent, type Mutation, type Role,
} from '../core/model.js';
import type { Database, Queryable } from './db.js';

type Profile = { name: string; agent: Agent; repository: string };
type Workspace = { id: string; name: string; repository: string; head: string | number };
type Member = { id: string; name: string; role: Role; agent: Agent; last_seen: Date | string | null };
type Invite = { handle: string; role: Exclude<Role, 'owner'>; expires: Date | string; remaining: number; revoked: boolean };
const blob = (value: unknown) => JSON.stringify(value);
const first = async <T>(db: Queryable, sql: string, params: unknown[] = []) => (await db.rows<T>(sql, params))[0];
const mismatch = () => new MeshError(409, 'repository_mismatch', 'This invitation belongs to a different Git repository.');
const deny = () => new MeshError(403, 'forbidden', 'Your credential cannot perform this operation.');
const invalidRecovery = () => new MeshError(401, 'recovery_unavailable', 'This recovery code is invalid or has already been used.');
export const developerId = (member: string) => 'developer:' + member;
export const agentId = (member: string, agent: Agent) => 'agent:' + member + ':' + agent;
export const fileId = (member: string, path: string) => 'file:' + hash(path).slice(0, 24) + ':' + member;
export const workspaceCapacity = 10000;
export function requireOwner(auth: Identity) {
  if (auth.role !== 'owner' || auth.scope === 'agent') throw deny();
}
function workspaceName(value: Workspace | undefined) {
  if (!value) throw new MeshError(404, 'workspace_missing', 'Workspace unavailable.');
  return value;
}
export class Store {
  constructor(public db: Database, private provisionKey?: string) {}

  async authenticate(token: string): Promise<Identity> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new MeshError(401, 'bad_credential', 'Sign in with a valid workspace credential.');
    const digest = hash(token);
    const auth = await first<Identity & { expires: Date | string }>(this.db, `SELECT m.id,m.workspace,m.name,m.role,c.scope,c.expires FROM credentials c JOIN members m ON m.id=c.member
      WHERE c.digest=$1 AND c.expires>now() AND m.revoked IS NULL`, [digest]);
    if (!auth) throw new MeshError(401, 'bad_credential', 'This credential expired or was revoked.');
    const { expires, ...identity } = auth;
    if (identity.scope === 'device' && new Date(expires).getTime() - Date.now() < 30 * 86400000) {
      await this.db.rows("UPDATE credentials SET expires=now()+interval '90 days' WHERE digest=$1 AND expires<now()+interval '30 days'", [digest]);
    }
    return identity;
  }

  private async issueDevice(tx: Queryable, workspace: string, member: string, name: string, role: Role): Promise<Credential> {
    const token = randomToken();
    await tx.rows("INSERT INTO credentials(digest,member,scope,expires) VALUES($1,$2,'device',now()+interval '90 days')", [hash(token), member]);
    return { token, workspace, member, name, role };
  }

  private async addMember(tx: Queryable, workspace: string, profile: Profile, role: Role): Promise<Credential> {
    const member = randomUUID();
    await tx.rows('INSERT INTO members(id,workspace,name,role,agent) VALUES($1,$2,$3,$4,$5)', [member, workspace, profile.name, role, profile.agent]);
    return this.issueDevice(tx, workspace, member, profile.name, role);
  }

  private async audit(tx: Queryable, workspace: string, actor: string, action: string, target?: string) {
    await tx.rows('INSERT INTO access_audit(workspace,actor,action,target) VALUES($1,$2,$3,$4)', [workspace, actor, action, target ?? null]);
  }

  async accessAudit(auth: Identity) {
    requireOwner(auth);
    return this.db.rows('SELECT actor,action,target,at FROM access_audit WHERE workspace=$1 ORDER BY id DESC LIMIT 100', [auth.workspace]);
  }

  // Serialize credential issuance with recovery and member revocation.
  private async validateDevice(tx: Queryable, auth: Identity, token: string) {
    if (auth.scope !== 'device') throw deny();
    const member = await first<Member>(tx, 'SELECT id FROM members WHERE id=$1 AND revoked IS NULL FOR UPDATE', [auth.id]);
    if (!member || !await first(tx, "SELECT 1 FROM credentials WHERE digest=$1 AND member=$2 AND scope='device' AND expires>now()", [hash(token), auth.id])) {
      throw new MeshError(401, 'bad_credential', 'This credential expired or was revoked.');
    }
  }

  async issueRecovery(auth: Identity, deviceToken: string) {
    requireOwner(auth);
    const code = randomToken();
    await this.db.transaction(async tx => {
      await this.validateDevice(tx, auth, deviceToken);
      await tx.rows(`INSERT INTO owner_recovery(workspace,member,digest) VALUES($1,$2,$3)
        ON CONFLICT(workspace) DO UPDATE SET member=excluded.member,digest=excluded.digest`, [auth.workspace, auth.id, hash(code)]);
      await this.audit(tx, auth.workspace, auth.id, 'owner_recovery_issued');
    });
    return { code };
  }

  async recoverOwner(workspace: string, code: string, repository: string, agent: Agent) {
    return this.db.transaction(async tx => {
      const digest = hash(code);
      const match = await first<{ member: string; repository: string }>(tx, `SELECT r.member,w.repository FROM owner_recovery r
        JOIN workspaces w ON w.id=r.workspace WHERE r.workspace=$1 AND r.digest=$2`, [workspace, digest]);
      if (!match) throw invalidRecovery();
      if (match.repository !== repository) throw mismatch();
      const member = await first<Member>(tx, "SELECT id,name,role FROM members WHERE id=$1 AND workspace=$2 AND role='owner' AND revoked IS NULL FOR UPDATE", [match.member, workspace]);
      if (!member) throw invalidRecovery();
      const used = await tx.rows('DELETE FROM owner_recovery WHERE workspace=$1 AND digest=$2 RETURNING member', [workspace, digest]);
      if (!used.length) throw invalidRecovery();
      await tx.rows('DELETE FROM credentials WHERE member=$1', [member.id]);
      await tx.rows('UPDATE members SET agent=$1,last_seen=now() WHERE id=$2', [agent, member.id]);
      const credentials = await this.issueDevice(tx, workspace, member.id, member.name, member.role);
      await this.audit(tx, workspace, member.id, 'owner_recovered');
      return credentials;
    });
  }

  async createWorkspace(name: string, profile: Profile, supplied?: string) {
    if (this.provisionKey && (!supplied || !timingSafeEqual(Buffer.from(hash(this.provisionKey)), Buffer.from(hash(supplied))))) throw deny();
    const result = await this.db.transaction(async tx => {
      const workspace = randomUUID();
      await tx.rows('INSERT INTO workspaces(id,name,repository) VALUES($1,$2,$3)', [workspace, name, profile.repository]);
      const owner = await this.addMember(tx, workspace, profile, 'owner');
      await this.audit(tx, workspace, owner.member, 'workspace_created');
      return owner;
    });
    return result;
  }

  async createInvite(auth: Identity, role: Exclude<Role, 'owner'>, hours: number, uses: number) {
    requireOwner(auth);
    const code = randomToken();
    const handle = randomUUID();
    await this.db.transaction(async tx => {
      await tx.rows("INSERT INTO invites(digest,workspace,handle,role,expires,remaining) VALUES($1,$2,$3,$4,now()+$5*interval '1 hour',$6)",
        [hash(code), auth.workspace, handle, role, hours, uses]);
      await this.audit(tx, auth.workspace, auth.id, 'invitation_created', handle);
    });
    return { code, handle, role, hours, uses };
  }

  async invites(auth: Identity) {
    requireOwner(auth);
    return this.db.rows<Invite>('SELECT handle,role,expires,remaining,revoked FROM invites WHERE workspace=$1 ORDER BY expires DESC LIMIT 100', [auth.workspace]);
  }

  async revokeInvite(auth: Identity, handle: string) {
    requireOwner(auth);
    await this.db.transaction(async tx => {
      const found = await tx.rows('UPDATE invites SET revoked=true WHERE workspace=$1 AND handle=$2 RETURNING handle', [auth.workspace, handle]);
      if (!found.length) throw new MeshError(404, 'invite_missing', 'Invitation not found.');
      await this.audit(tx, auth.workspace, auth.id, 'invitation_revoked', handle);
    });
    return { revoked: true };
  }

  async revokeMember(auth: Identity, member: string) {
    requireOwner(auth);
    if (auth.id === member) throw new MeshError(409, 'owner_required', 'The workspace owner cannot be removed.');
    await this.db.transaction(async tx => {
      const found = await tx.rows('UPDATE members SET revoked=now() WHERE workspace=$1 AND id=$2 RETURNING id', [auth.workspace, member]);
      if (!found.length) throw new MeshError(404, 'member_missing', 'Member not found.');
      await tx.rows('DELETE FROM credentials WHERE member=$1', [member]);
      await this.audit(tx, auth.workspace, auth.id, 'device_revoked', member);
    });
    return { revoked: true };
  }

  async join(code: string, profile: Profile) {
    return this.db.transaction(async tx => {
      const invite = await first<{ workspace: string; role: Exclude<Role, 'owner'>; repository: string }>(tx,
        `SELECT i.workspace,i.role,w.repository FROM invites i JOIN workspaces w ON w.id=i.workspace
         WHERE i.digest=$1 AND i.expires>now() AND i.remaining>0 AND NOT i.revoked FOR UPDATE OF i`, [hash(code)]);
      if (!invite) throw new MeshError(404, 'invite_unavailable', 'Invitation expired, was revoked, or has no uses left.');
      if (invite.repository !== profile.repository) throw mismatch();
      await tx.rows('UPDATE invites SET remaining=remaining-1 WHERE digest=$1', [hash(code)]);
      const member = await this.addMember(tx, invite.workspace, profile, invite.role);
      await this.audit(tx, invite.workspace, member.member, 'device_joined');
      return member;
    });
  }

  async session(auth: Identity, deviceToken: string, scope: 'dashboard' | 'agent') {
    const token = randomToken();
    const hours = scope === 'dashboard' ? 8 : 24;
    await this.db.transaction(async tx => {
      await this.validateDevice(tx, auth, deviceToken);
      await tx.rows("INSERT INTO credentials(digest,member,scope,expires) VALUES($1,$2,$3,now()+$4*interval '1 hour')",
        [hash(token), auth.id, scope, hours]);
    });
    return { token, expiresIn: hours * 3600 };
  }

  async rename(auth: Identity, name: string) {
    requireOwner(auth);
    await this.db.transaction(async tx => {
      await tx.rows('UPDATE workspaces SET name=$1 WHERE id=$2', [name, auth.workspace]);
      await this.audit(tx, auth.workspace, auth.id, 'workspace_renamed');
    });
    return { name };
  }

  async workspace(id: string, tx: Queryable = this.db) {
    return workspaceName(await first<Workspace>(tx, 'SELECT id,name,repository,head FROM workspaces WHERE id=$1', [id]));
  }

  async members(id: string) {
    return this.db.rows<Member>('SELECT id,name,role,agent,last_seen FROM members WHERE workspace=$1 AND revoked IS NULL ORDER BY name,id', [id]);
  }

  async touch(auth: Identity, agent: Agent) {
    await this.db.rows('UPDATE members SET last_seen=now(),agent=$1 WHERE id=$2 AND revoked IS NULL', [agent, auth.id]);
    return { seen: true };
  }

  async graph(workspace: string, at?: number, tx: Queryable = this.db) {
    return (await tx.rows<{ record: Entity }>(at === undefined ?
      'SELECT record FROM entities WHERE workspace=$1 ORDER BY id' :
      'SELECT DISTINCT ON(id) record FROM versions WHERE workspace=$1 AND rev<=$2 ORDER BY id,rev DESC',
    at === undefined ? [workspace] : [workspace, at])).map(row => row.record).sort((a, b) => order(a.id, b.id));
  }

  async entityCount(workspace: string) {
    return (await first<{ count: number }>(this.db, 'SELECT count(*)::int count FROM entities WHERE workspace=$1', [workspace]))!.count;
  }

  async history(workspace: string, id: string, before: number, limit: number) {
    return (await this.db.rows<{ record: Entity }>(
      'SELECT record FROM versions WHERE workspace=$1 AND id=$2 AND rev<$3 ORDER BY rev DESC LIMIT $4', [workspace, id, before, limit],
    )).map(row => row.record);
  }

  async replay(workspace: string, after: number, focus: string[], limit = 40) {
    const head = Number((await this.workspace(workspace)).head);
    if (after > head) throw new MeshError(409, 'cursor_ahead', 'The cursor is ahead of the workspace revision.', { head });
    const rows = await this.db.rows<{ payload: MeshEvent }>(`SELECT payload FROM events WHERE workspace=$1
      AND rev>$2 AND rev<=$3 AND (cardinality($4::text[])=0 OR subjects && $4::text[]) ORDER BY rev LIMIT $5`,
    [workspace, after, head, focus, limit + 1]);
    const events = rows.slice(0, limit).map(row => row.payload);
    const more = rows.length > limit;
    return { events, through: more ? events.at(-1)!.rev : head, more };
  }

  async recent(workspace: string) {
    return (await this.db.rows<{ payload: MeshEvent }>(
      'SELECT payload FROM events WHERE workspace=$1 ORDER BY rev DESC LIMIT 24', [workspace],
    )).map(row => {
      const { rev, actor, at, op, entities } = row.payload;
      return { rev, actor, at, op, count: entities.length, entity: entities[0]?.id, title: entities[0]?.title };
    });
  }

  async recordUsage(workspace: string, used: number, full: number, omitted: number, latency: number) {
    await this.db.rows('INSERT INTO usage_metrics(workspace,budget_units,full_units,omitted,latency_ms) VALUES($1,$2,$3,$4,$5)',
      [workspace, used, full, omitted, latency]);
  }

  async analytics(workspace: string) {
    return first<{ requests: number; units: number; full: number; meanMs: number; omissions: number }>(this.db,
      `SELECT count(*)::int requests,coalesce(sum(budget_units),0)::float8 units,coalesce(sum(full_units),0)::float8 full,
       coalesce(avg(latency_ms),0)::float8 "meanMs",coalesce(sum(omitted),0)::int omissions
       FROM (SELECT * FROM usage_metrics WHERE workspace=$1 AND at>now()-interval '7 days' ORDER BY at DESC LIMIT 1000) samples`, [workspace]);
  }

  async pruneExpired() {
    await this.db.rows("DELETE FROM credentials WHERE expires<now()-interval '1 day'");
    await this.db.rows("DELETE FROM invites WHERE expires<now()-interval '30 days'");
    await this.db.rows("DELETE FROM usage_metrics WHERE at<now()-interval '7 days'");
  }

  async mutate(auth: Identity, input: Mutation) {
    if (auth.role === 'viewer' || auth.scope === 'dashboard' || (input.op === 'observe' && auth.scope !== 'device')) throw deny();
    const digest = hash(blob(input));
    return this.db.transaction(async tx => {
      const workspace = workspaceName(await first<Workspace>(tx, 'SELECT * FROM workspaces WHERE id=$1 FOR UPDATE', [auth.workspace]));
      const prior = await first<{ payload: MeshEvent; request_hash: string }>(tx,
        'SELECT payload,request_hash FROM events WHERE workspace=$1 AND actor=$2 AND event_key=$3', [auth.workspace, auth.id, input.key]);
      if (prior) {
        if (prior.request_hash !== digest) throw new MeshError(409, 'key_reused', 'This idempotency key was used for different content.');
        return { ...prior.payload, duplicate: true };
      }
      const before = await this.graph(auth.workspace, undefined, tx);
      const graph = asGraph(before);
      const rev = Number(workspace.head) + 1;
      const at = new Date().toISOString();
      const base = { revision: rev, updatedAt: at, owner: auth.id, requirements: [], claims: [], edges: [] };
      const changes: Entity[] = [];
      if (input.op === 'declare') {
        const entity = input.entity;
        const existing = graph.get(entity.id);
        if (/^(file|symbol|developer|agent):/.test(entity.id) || (existing && existing.source !== 'declared')) throw deny();
        if (existing && existing.owner !== auth.id && auth.role !== 'owner') throw deny();
        if (existing && existing.kind !== entity.kind) throw new MeshError(409, 'kind_changed', 'An existing entity keeps its original kind.');
        if ((existing?.revision ?? 0) !== input.expected) {
          throw new MeshError(409, 'revision_conflict', 'The entity revision changed. Explore it before retrying.', { current: existing?.revision ?? 0 });
        }
        if (entity.edges.some(edge => edge.to === entity.id || !graph.has(edge.to))) throw new MeshError(422, 'invalid_edge', 'Each edge must target another existing workspace entity.');
        const baseline: Record<string, number> = {};
        const seen = new Set([entity.id]);
        const queue = entity.edges.filter(edge => edge.type === 'depends').map(edge => edge.to);
        for (const target of queue) {
          if (seen.has(target)) continue;
          seen.add(target);
          const dependency = graph.get(target)!;
          if (dependency.kind === 'contract') baseline[target] = dependency.revision;
          queue.push(...dependency.edges.filter(edge => edge.type === 'depends' && graph.has(edge.to)).map(edge => edge.to));
        }
        changes.push({ ...base, ...entity, owner: existing?.owner ?? auth.id, source: 'declared', baseline });
      } else {
        const paths = new Set<string>();
        for (const file of input.files) {
          if (paths.has(file.path)) throw new MeshError(422, 'duplicate_path', 'Report each file once per observation.');
          paths.add(file.path);
          const key = fileId(auth.id, file.path);
          const existing = graph.get(key);
          const previousSymbols = before.filter(node => node.kind === 'symbol' && node.owner === auth.id &&
            node.path === file.path && node.state !== 'archived');
          if (!file.blob && !existing) continue;
          // The blob commits both program and metadata. Repeated scans do not change graph freshness.
          if (existing?.blob === file.blob && existing?.state === (file.blob ? 'implemented' : 'archived')) continue;
          const symbols = file.blob ? [...new Set(file.symbols)].sort(order) : [];
          const symbolIds = symbols.map(name => 'symbol:' + hash(file.path + '#' + name).slice(0, 24) + ':' + auth.id);
          const state = file.blob ? 'implemented' : 'archived';
          changes.push({ ...base, id: key, kind: 'file', state, source: 'git', title: file.path, path: file.path,
            commit: file.commit, blob: file.blob, edges: [
              ...symbolIds.map(to => ({ type: 'contains' as const, to })),
              ...(file.blob ? file.imports.map(path => ({ type: 'depends' as const, to: fileId(auth.id, path) })) : []),
            ] });
          symbols.forEach((name, index) => changes.push({ ...base, id: symbolIds[index], title: name,
            kind: 'symbol', state, source: 'git', path: file.path, commit: file.commit, blob: file.blob }));
          for (const old of previousSymbols) if (!symbolIds.includes(old.id)) {
            changes.push({ ...old, state: 'archived', revision: rev, updatedAt: at, commit: file.commit });
          }
        }
      }
      const current = await first<Member>(tx, 'SELECT id,name,role,agent,last_seen FROM members WHERE id=$1 AND revoked IS NULL', [auth.id]);
      if (!current) throw deny();
      const dev = developerId(auth.id);
      const agent = agentId(auth.id, current.agent);
      if (!graph.has(dev) || !graph.has(agent)) {
        const edges = graph.get(dev)?.edges.filter(edge => edge.to !== agent) ?? [];
        changes.push(
          { ...base, id: dev, kind: 'developer', state: 'implemented', source: 'system', title: current.name,
            edges: [...edges, { to: agent, type: 'owns' }] },
          { ...base, id: agent, kind: 'agent', state: 'implemented', source: 'system', title: current.agent, agent: current.agent },
        );
      }
      if (before.length + changes.filter(entity => !graph.has(entity.id)).length > workspaceCapacity) {
        throw new MeshError(422, 'workspace_capacity', 'This workspace reached the 10,000-entity limit.');
      }
      for (const entity of changes) graph.set(entity.id, entity);
      const subjects = affected(changes.map(entity => entity.id), before, [...graph.values()]);
      const event: MeshEvent = { rev, actor: auth.id, at, op: input.op, entities: changes, subjects };
      await tx.rows('UPDATE workspaces SET head=$1 WHERE id=$2', [rev, auth.workspace]);
      await tx.rows('INSERT INTO events(workspace,rev,actor,event_key,request_hash,subjects,payload) VALUES($1,$2,$3,$4,$5,$6::text[],$7::jsonb)',
        [auth.workspace, rev, auth.id, input.key, digest, '{' + subjects.map(subject => '"' + subject + '"').join(',') + '}', blob(event)]);
      for (const entity of changes) {
        const values = [auth.workspace, entity.id, rev, blob(entity)];
        await tx.rows('INSERT INTO entities(workspace,id,rev,record) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(workspace,id) DO UPDATE SET rev=$3,record=$4::jsonb', values);
        await tx.rows('INSERT INTO versions(workspace,id,rev,record) VALUES($1,$2,$3,$4::jsonb)', values);
      }
      return event;
    });
  }
}
