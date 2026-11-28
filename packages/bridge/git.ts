import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { posix, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import Parser from 'web-tree-sitter';
import { hash, observation, order, type Mutation, type Observation } from '../core/model.js';
import type { Local } from './local.js';

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const gitHash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const languages: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.py': 'python', '.go': 'go', '.rs': 'rust', '.java': 'java', '.cs': 'c_sharp',
};
const metadataExtensions = new Set(['.md', '.mdx', '.json', '.toml', '.yaml', '.yml', '.sql', '.proto', '.graphql',
  '.html', '.css', '.txt', '.sh', '.rb', '.php', '.kt', '.c', '.h', '.cpp', '.swift']);
const nameTypes = new Set(['class_declaration', 'function_declaration', 'method_definition', 'interface_declaration',
  'type_alias_declaration', 'enum_declaration', 'variable_declarator', 'function_definition', 'class_definition',
  'method_declaration', 'function_item', 'struct_item', 'trait_item', 'enum_item', 'type_spec']);
const grammars = new Map<string, Promise<Parser.Language>>();
let parserReady: Promise<void> | undefined;

export async function git(cwd: string, ...args: string[]) {
  return (await exec('git', ['-C', cwd, ...args], {
    maxBuffer: 16 * 1024 * 1024, timeout: 7000, windowsHide: true,
  })).stdout;
}
export async function rootFor(cwd: string) {
  try { return realpathSync(resolve((await git(cwd, 'rev-parse', '--show-toplevel')).trim())); }
  catch { throw new Error('Run Consensus in a Git working tree.'); }
}
export async function repositoryId(cwd: string) {
  const roots = (await git(cwd, 'rev-list', '--max-parents=0', 'HEAD')).trim().split(/\s+/).sort(order);
  if (!roots.length || !roots.every(value => gitHash.test(value))) throw new Error('A fully cloned Git repository with an initial commit is required.');
  if ((await git(cwd, 'rev-parse', '--is-shallow-repository')).trim() === 'true') throw new Error('Fetch full Git history before joining this workspace.');
  return hash(roots.join('\n'));
}

function relativeImport(path: string, specifier: string, paths: Set<string>) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return;
  const normalized = posix.normalize(posix.join(posix.dirname(path), specifier));
  const withoutJs = normalized.replace(/\.(?:m?js|jsx)$/, '');
  return [normalized, ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.js']
    .flatMap(ext => [normalized + ext, withoutJs + ext])].find(candidate => paths.has(candidate));
}

async function analyze(path: string, content: string, paths: Set<string>) {
  const language = languages[posix.extname(path).toLowerCase()];
  if (!language || content.includes('\0')) return { symbols: [], imports: [] };
  parserReady ??= Parser.init();
  await parserReady;
  if (!grammars.has(language)) {
    grammars.set(language, Parser.Language.load(require.resolve('tree-sitter-wasms/out/tree-sitter-' + language + '.wasm')));
  }
  const parser = new Parser();
  parser.setLanguage(await grammars.get(language)!);
  const tree = parser.parse(content);
  const symbols = new Set<string>();
  const imports = new Set<string>();
  try {
    const cursor = tree.walk();
    try {
      for (const node of cursorTraversal(cursor)) {
        if (nameTypes.has(node.type) && symbols.size < 80) {
          const name = node.childForFieldName('name')?.text;
          if (name && /^[\p{L}_][\p{L}\p{N}_]{0,79}$/u.test(name)) symbols.add(name);
        }
        if ((node.type === 'import_statement' || node.type === 'export_statement') && imports.size < 30) {
          const specifier = node.childForFieldName('source')?.text.slice(1, -1);
          const resolved = specifier && relativeImport(path, specifier, paths);
          if (resolved) imports.add(resolved);
        }
      }
    } finally { cursor.delete(); }
  } finally {
    tree.delete();
    parser.delete();
  }
  return { symbols: [...symbols].sort(order), imports: [...imports].sort(order) };
}

function* cursorTraversal(cursor: Parser.TreeCursor) {
  do {
    yield cursor.currentNode;
    if (cursor.gotoFirstChild()) continue;
    while (!cursor.gotoNextSibling()) if (!cursor.gotoParent()) return;
  } while (true);
}

export async function scanRepository(root: string, local: Local, full = false) {
  const last = local.get<string>('gitHead');
  const head = (await git(root, 'rev-parse', 'HEAD')).trim();
  if (!full && head === last) return { head, changed: 0 };
  if (!gitHash.test(head)) throw new Error('Invalid Git revision.');
  const listing = (await git(root, 'ls-tree', '-rlz', head)).split('\0');
  const entries = new Map<string, { blob: string; size: number }>();
  for (const entry of listing) {
    const match = entry.match(/^100(?:644|755) blob ([a-f0-9]{40,64}) +(\d+)\t([\s\S]+)$/);
    if (!match) continue;
    const [, blob, size, path] = match;
    const ext = posix.extname(path).toLowerCase();
    if ((!languages[ext] && !metadataExtensions.has(ext)) || !observation.safeParse({ path, commit: head }).success) continue;
    entries.set(path, { blob, size: Number(size) });
  }
  const paths = new Set(entries.keys());
  const prior = local.files();
  const files = new Map([...entries].map(([path, entry]) => [path, entry.blob]));
  const deltas: Observation[] = [];
  for (const [path, entry] of entries) {
    if (!full && prior.get(path) === entry.blob) continue;
    const metadata = entry.size <= 384000 && languages[posix.extname(path).toLowerCase()]
      ? await analyze(path, await git(root, 'cat-file', 'blob', entry.blob), paths) :
      { symbols: [], imports: [] };
    const symbols = metadata.symbols.filter(symbol => observation.safeParse({ path, commit: head, symbols: [symbol] }).success);
    deltas.push(observation.parse({ path, commit: head, blob: entry.blob, imports: metadata.imports, symbols }));
  }
  for (const [path] of prior) if (!entries.has(path)) deltas.push(observation.parse({ path, commit: head }));
  const events: Mutation[] = [];
  for (let index = 0; index < deltas.length; index += 10) {
    events.push({ op: 'observe', key: randomUUID(), files: deltas.slice(index, index + 10) });
  }
  const staged = local.stage(last, head, files, events);
  return { head, changed: staged ? deltas.length : 0 };
}
