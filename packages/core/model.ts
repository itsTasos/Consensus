import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';

export const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const kinds = ['task', 'component', 'file', 'symbol', 'contract', 'decision', 'developer', 'agent'] as const;
export const states = ['planned', 'implemented', 'archived'] as const;
export const agents = ['codex', 'claude', 'antigravity', 'generic'] as const;
export const roles = ['owner', 'member', 'viewer'] as const;
const text = z.string().trim();
const secret = /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_|github_pat_|glpat-|sk-(?:proj-|ant-)?|xox[baprs]-)[A-Za-z0-9_-]{12,}|(?:password|secret|api[_-]?key|token)\s*[:=]\s*["']?[A-Za-z0-9/+_=-]{8,}|(?:https?|postgres(?:ql)?):\/\/[^\s/@:]+:[^\s/@]+@/i;
export const id = z.string().min(1).max(220).regex(/^[\p{L}\p{N}_./:@#-]+$/u)
  .refine(value => !secret.test(value), 'Possible secret in identifier');
export function safeRepoPath(path: string) {
  return !path.split('/').some(part => !part || part === '..' || part === '.' ||
    /^(?:\.(?:git|env|ssh|npmrc|netrc|consensus|contextmesh|aws|codex|claude|agents)(?:[.-]|$)|node_modules$|(?:secrets?|credentials?)(?:[.-]|$)|.*\.(?:pem|key|pfx|p12)$)/i.test(part));
}
const safe = (max: number) => text.min(1).max(max).refine(value => !secret.test(value), 'Possible secret in shared text');
export const repoPath = id.refine(safeRepoPath, 'Unsafe repository path');
export const edge = z.object({
  to: id, type: z.enum(['depends', 'contains', 'implements', 'owns']),
}).strict();
export const entityInput = z.object({
  id, kind: z.enum(['task', 'component', 'contract', 'decision']),
  title: safe(150), state: z.enum(states),
  summary: safe(1200).optional(),
  requirements: z.array(safe(350)).max(8).default([]),
  claims: z.array(repoPath).max(30).default([]),
  edges: z.array(edge).max(30).default([]),
}).strict();
const gitHash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const observation = z.object({
  path: repoPath, commit: gitHash, blob: gitHash.optional(),
  symbols: z.array(id).max(80).default([]),
  imports: z.array(repoPath).max(30).default([]),
}).strict();
export const mutation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('declare'), key: z.string().uuid(), expected: revision, entity: entityInput }).strict(),
  z.object({ op: z.literal('observe'), key: z.string().uuid(), files: z.array(observation).min(1).max(30) }).strict(),
]);
export const selector = z.object({
  focus: z.array(id).max(20).default([]), query: z.string().trim().max(180).optional(),
  budget: z.number().int().min(256).max(24000).default(3000), since: revision.optional(),
}).strict();
export const authInput = z.object({
  name: safe(60), agent: z.enum(agents), repository: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const presenceInput = z.object({ agent: z.enum(agents) }).strict();
export const teamName = safe(70);
export type Role = typeof roles[number];
export type Agent = typeof agents[number];
export type Edge = z.infer<typeof edge>;
export type Mutation = z.infer<typeof mutation>;
export type Observation = z.infer<typeof observation>;
export type Selector = z.infer<typeof selector>;
export type EntityInput = z.infer<typeof entityInput>;
export type Entity = Omit<EntityInput, 'kind'> & {
  kind: typeof kinds[number]; owner: string; revision: number;
  source: 'declared' | 'git' | 'system'; updatedAt: string;
  commit?: string; blob?: string; path?: string; agent?: Agent;
  baseline?: Record<string, number>;
};
export type MeshEvent = {
  rev: number; actor: string; at: string; op: Mutation['op'] | 'presence';
  entities: Entity[]; subjects: string[];
};
export type Identity = { id: string; workspace: string; name: string; role: Role; scope: 'device' | 'dashboard' | 'agent' };
export type Credential = { token: string; workspace: string; member: string; name: string; role: Role };
export type Conflict = { type: 'overlap' | 'incompatible' | 'stale'; entities: string[]; detail: string };
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const randomToken = () => randomBytes(32).toString('base64url');
export const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const tokens = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
export const relatedPath = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

export class MeshError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}
