import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  Activity, ArrowRight, Boxes, Cable, Check, ChevronRight, CircleAlert, Clipboard, Command,
  GitBranch, GitPullRequestArrow, LayoutDashboard, Link, ListTodo, LogOut, Network, Plus, Settings2, Users,
} from 'lucide-react';
import type { Conflict, Entity, Role } from '../../core/model.js';
import { Graph } from './Graph.js';
import './styles.css';

type Member = { id: string; name: string; role: Role; agent: string; last_seen: string | null };
type Journal = { rev: number; actor: string; at: string; op: 'observe' | 'declare' | 'presence'; count: number; entity?: string; title?: string };
type Snapshot = { workspace: { id: string; name: string; rev: number }; me: string; role: Role; entities: Entity[];
  members: Member[]; activity: Journal[]; conflicts: Conflict[];
  analytics: { requests: number; units: number; full: number; meanMs: number; omissions: number } };
type Invitation = { handle: string; role: Role; expires: string; remaining: number; revoked: boolean };
type Page = 'Overview' | 'Knowledge graph' | 'Tasks' | 'Activity' | 'Workspace';
const navigation = [
  ['Overview', LayoutDashboard], ['Knowledge graph', Network], ['Tasks', ListTodo], ['Activity', Activity], ['Workspace', Settings2],
] as const;
const human = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const number = (value: number) => new Intl.NumberFormat().format(value);
const date = (at: string) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at));
const online = (at: string | null) => !!at && Date.now() - new Date(at).getTime() < 90000;
const sessionKey = 'consensus-session';
const previousSessionKey = 'contextmesh-session';
function initialToken() {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const key = fragment.get('session');
  if (key) {
    history.replaceState(null, '', location.pathname + location.search);
    if (/^[A-Za-z0-9_-]{43}$/.test(key)) sessionStorage.setItem(sessionKey, key);
  }
  const previous = sessionStorage.getItem(previousSessionKey);
  sessionStorage.removeItem(previousSessionKey);
  if (!sessionStorage.getItem(sessionKey) && previous) sessionStorage.setItem(sessionKey, previous);
  return sessionStorage.getItem(sessionKey) ?? '';
}
async function api<T>(token: string, path: string, method = 'GET', body?: unknown): Promise<T> {
  const result = await fetch('/api/' + path, {
    method, cache: 'no-store', signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await result.json();
  if (!result.ok) {
    if (result.status === 401) window.dispatchEvent(new Event('mesh-logout'));
    throw new Error(json.message || 'Workspace request failed.');
  }
  return json as T;
}
function Panel({ title, children, trailing, className = '' }: { title: string; children: ReactNode; trailing?: ReactNode; className?: string }) {
  return <section className={'panel ' + className}><div className="panel-head"><h2>{title}</h2>{trailing}</div>{children}</section>;
}
function Empty({ children }: { children: ReactNode }) { return <p className="empty">{children}</p>; }
function Badge({ children, tone = 'slate' }: { children: ReactNode; tone?: string }) {
  return <span className={'badge ' + tone}><i className={'dot ' + tone} />{children}</span>;
}

function ActivityList({ data, select, compact = false }: { data: Snapshot; select: (key: string) => void; compact?: boolean }) {
  const timeline = compact ? data.activity.slice(0, 5) : data.activity;
  if (!timeline.length) return <Empty>Intents, publications and Git observations will appear here.</Empty>;
  return <ol className="timeline">{timeline.map(event => {
    const name = data.members.find(member => member.id === event.actor)?.name ?? 'Former member';
    return <li key={event.rev}>
      <span className={'event-mark ' + event.op}>{event.op === 'observe' ? <GitBranch size={15} /> : <Cable size={15} />}</span>
      <div><b>{event.op === 'observe' ? 'Git metadata reported' : 'Graph entity updated'}</b>
        <p>{name} · {event.entity ? <button className="text-button" onClick={() => select(event.entity!)}>{event.title || event.entity}</button> : number(event.count) + ' changed'}</p>
        <time dateTime={event.at}>{date(event.at)}</time>
      </div><span className="rev">r{event.rev}</span>
    </li>;
  })}</ol>;
}

function Conflicts({ conflicts, select }: { conflicts: Conflict[]; select: (id: string) => void }) {
  if (!conflicts.length) return <Empty>No open conflicts. Overlapping claims and stale contract dependencies will appear here.</Empty>;
  return <ul className="conflicts">{conflicts.map(conflict =>
    <li key={conflict.type + conflict.entities.join(',')}><CircleAlert size={17} />
      <div><b>{({ overlap: 'Overlapping work', incompatible: 'Incompatible contract proposals', stale: 'Stale contract' })[conflict.type]}</b>
        <p>{conflict.detail}</p><div className="links">{conflict.entities.map(entity =>
          <button className="text-button" key={entity} onClick={() => select(entity)}>{entity}</button>)}</div></div>
    </li>)}</ul>;
}

function MemberList({ data, revoke }: { data: Snapshot; revoke?: (member: Member) => void }) {
  return <ul className="member-list">{data.members.map(member =>
    <li key={member.id}>
      <span className="avatar" aria-hidden>{member.name.split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase()}</span>
      <div className="member-name"><b>{member.name}</b><span>{member.agent === 'claude' ? 'Claude Code' : member.agent === 'codex' ? 'Codex' : 'Generic client'} · {human(member.role)}</span></div>
      <Badge tone={online(member.last_seen) ? 'teal' : 'slate'}>{online(member.last_seen) ? 'Recent' : 'Away'}</Badge>
      {revoke && member.id !== data.me && <button onClick={() => revoke(member)}>Remove</button>}
    </li>)}</ul>;
}

function Inspector({ data, token, entity, select, close }: { data: Snapshot; token: string; entity: Entity;
  select: (key: string) => void; close: () => void }) {
  const [history, setHistory] = useState<Entity[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [focused, setFocused] = useState<Entity | undefined>();
  const viewed = focused ?? entity;
  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const result = await api<{ history: Entity[]; next: number | null }>(token,
        'explore?id=' + encodeURIComponent(entity.id) + '&limit=8' + (next ? '&before=' + next : ''));
      setHistory(old => [...old, ...result.history]);
      setNext(result.next);
    } catch (reason) { setError((reason as Error).message); }
    finally { setLoading(false); }
  };
  return <Panel title="Entity details" trailing={<button onClick={close}>Close</button>}>
    <div className="inspector">
      <Badge tone={viewed.state === 'planned' ? 'amber' : 'teal'}>{human(viewed.state)}</Badge>
      <h3>{viewed.title}</h3><code>{viewed.id}</code>
      <dl><div><dt>Type</dt><dd>{human(viewed.kind)}</dd></div><div><dt>Revision</dt><dd>r{viewed.revision}</dd></div>
        <div><dt>Owner</dt><dd>{data.members.find(member => member.id === viewed.owner)?.name ?? 'Former member'}</dd></div>
        <div><dt>Provenance</dt><dd>{viewed.source === 'git' ? 'Git observation' : viewed.source === 'declared' ? 'Agent declaration' : 'Workspace system'}</dd></div></dl>
      {viewed.commit && <p>Commit <code>{viewed.commit.slice(0, 12)}</code></p>}
      {viewed.summary && <p>{viewed.summary}</p>}
      {viewed.requirements.length > 0 && <><h4>Requirements</h4><ul>{viewed.requirements.map((text, index) => <li key={index}>{text}</li>)}</ul></>}
      {viewed.claims.length > 0 && <><h4>Claimed paths</h4><ul>{viewed.claims.map(path => <li key={path}><code>{path}</code></li>)}</ul></>}
      {viewed.edges.length > 0 && <><h4>Links</h4><ul>{viewed.edges.map((edge, index) => <li key={index}>
        <button className="text-button" onClick={() => select(edge.to)}>{data.entities.find(node => node.id === edge.to)?.title ?? edge.to}</button> <span>· {edge.type}</span></li>)}</ul></>}
      {history.length > 0 && <><h4>Revision history</h4><div className="links">
        {history.map(item => <button key={item.revision} aria-pressed={viewed.revision === item.revision}
          onClick={() => setFocused(item.revision === entity.revision ? undefined : item)}>r{item.revision}</button>)}</div></>}
      {(!history.length || next) && <button disabled={loading} onClick={() => void load()}>{loading ? 'Loading history…' : history.length ? 'Load more revisions' : 'Show revision history'}</button>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  </Panel>;
}

function Tasks({ data, select }: { data: Snapshot; select: (id: string) => void }) {
  const [view, setView] = useState('all');
  const [mine, setMine] = useState(false);
  const tasks = data.entities.filter(item => item.kind === 'task' && (view === 'all' || item.state === view) && (!mine || item.owner === data.me));
  return <Panel title="Project tasks" trailing={<label className="check"><input type="checkbox" checked={mine} onChange={e => setMine(e.target.checked)} />My tasks</label>}>
    <div className="tabs" aria-label="Task state">{['all', 'planned', 'implemented'].map(state =>
      <button key={state} aria-pressed={view === state} onClick={() => setView(state)}>{human(state)}</button>)}</div>
    {tasks.length ? <div className="table-wrap"><table><thead><tr><th>Task</th><th>State</th><th>Owner</th><th>Dependencies</th><th>Revision</th></tr></thead>
      <tbody>{tasks.map(task => <tr key={task.id}><td><button className="text-button" onClick={() => select(task.id)}>{task.title}</button></td>
        <td><Badge tone={task.state === 'planned' ? 'amber' : 'teal'}>{human(task.state)}</Badge></td>
        <td>{data.members.find(member => member.id === task.owner)?.name ?? 'Former member'}</td>
        <td>{task.edges.filter(edge => edge.type === 'depends').length}</td><td className="rev">r{task.revision}</td></tr>)}</tbody></table></div>
      : <Empty>No tasks match this view. Agents can declare plans with the intent tool.</Empty>}
  </Panel>;
}

function Workspace({ token, data, refresh }: { token: string; data: Snapshot; refresh: () => Promise<void> }) {
  const [name, setName] = useState(data.workspace.name);
  const [role, setRole] = useState('member');
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [code, setCode] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState<Member>();
  const owner = data.role === 'owner';
  const loadInvites = useCallback(async () => setInvitations(await api<Invitation[]>(token, 'invites')), [token]);
  useEffect(() => {
    if (owner) void loadInvites().catch(reason => setError(reason.message));
  }, [owner, loadInvites]);
  const run = async (operation: () => Promise<void>) => {
    setBusy(true); setError(''); setMessage('');
    try { await operation(); }
    catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  };
  return <div className="overview-grid">
    <div className="stack">
      <Panel title="Workspace details"><div className="settings-body">
        <form className="inline-form" onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void run(async () => { await api(token, 'workspace', 'PATCH', { name }); await refresh(); setMessage('Workspace name saved.'); });
        }}><label>Workspace name<input value={name} onChange={e => setName(e.target.value)} maxLength={70} required disabled={!owner} /></label>
          {owner && <button disabled={busy || !name.trim() || name.trim() === data.workspace.name}>Save name</button>}</form>
        <p>Workspace ID <code>{data.workspace.id}</code></p>
      </div></Panel>
      {owner && <Panel title="Invitations"><div className="settings-body">
        <form className="inline-form" onSubmit={e => {
          e.preventDefault();
          void run(async () => {
            const invitation = await api<{ code: string }>(token, 'invites', 'POST', { role });
            const payload = btoa(JSON.stringify({ server: location.origin, code: invitation.code })).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
            setCode('consensus join cm1.' + payload);
            await loadInvites();
          });
        }}><label>Member role<select value={role} onChange={e => setRole(e.target.value)}><option value="member">Member</option><option value="viewer">Viewer</option></select></label>
          <button className="primary" disabled={busy}><Plus size={16} />Create invitation</button></form>
        <p>Invitations expire after 24 hours and allow one join.</p>
        {code && <div className="invite-code"><input aria-label="Join command" readOnly value={code} />
          <button aria-label="Copy join command" onClick={() => void run(async () => { await navigator.clipboard.writeText(code); setMessage('Join command copied.'); })}><Clipboard size={16} />Copy</button></div>}
        {invitations.length > 0 && <div className="table-wrap"><table><thead><tr><th>Role</th><th>Expires</th><th>State</th><th>Action</th></tr></thead>
          <tbody>{invitations.map(invite => {
            const active = !invite.revoked && invite.remaining > 0 && new Date(invite.expires).getTime() > Date.now();
            return <tr key={invite.handle}><td>{human(invite.role)}</td><td>{date(invite.expires)}</td>
              <td>{invite.revoked ? 'Revoked' : active ? 'Available' : invite.remaining ? 'Expired' : 'Used'}</td>
              <td>{active && <button disabled={busy} onClick={() => void run(async () => {
                await api(token, 'invites/' + invite.handle, 'DELETE'); setCode(''); await loadInvites(); setMessage('Invitation revoked.');
              })}>Revoke</button>}</td></tr>;
          })}</tbody></table></div>}
      </div></Panel>}
      {message && <div className="notice" role="status"><Check size={16} />{message}</div>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
    <Panel title="Developers & agents"><MemberList data={data} revoke={owner ? setRemove : undefined} />
      {remove && <div className="settings-body"><p>Remove workspace access for {remove.name}?</p><div className="links">
        <button onClick={() => setRemove(undefined)}>Cancel</button>
        <button className="danger" disabled={busy} onClick={() => void run(async () => {
          await api(token, 'members/' + remove.id, 'DELETE'); setRemove(undefined); await refresh(); setMessage('Workspace access removed.');
        })}>Remove access</button></div></div>}
    </Panel>
  </div>;
}

function Analytics({ data }: { data: Snapshot }) {
  const { requests, meanMs, full, units, omissions } = data.analytics;
  return <Panel title="Context efficiency" trailing={<span className="hint">Last 7 days</span>}>
    {!requests ? <Empty>Context requests will populate efficiency and latency measurements.</Empty> :
      <div className="measure"><dl><div><dt>Capsules generated</dt><dd>{number(requests)}</dd></div>
        <div><dt>Capsule bytes</dt><dd>{number(units)}</dd></div><div><dt>Full graph bytes</dt><dd>{number(full)}</dd></div>
        <div><dt>Average compile time</dt><dd>{meanMs.toFixed(1)} ms</dd></div><div><dt>Reported omissions</dt><dd>{number(omissions)}</dd></div></dl>
      <p>Measurements cover the latest {number(requests)} requests in this window.</p></div>}
  </Panel>;
}

function Brand() { return <div className="brand"><span className="brand-mark"><Network size={21} /></span><span>Consensus</span></div>; }

function Dashboard() {
  const [token, setToken] = useState(initialToken);
  const [data, setData] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [connection, setConnection] = useState(false);
  const [fresh, setFresh] = useState<Date>();
  const [page, setPage] = useState<Page>('Overview');
  const [selected, select] = useState('');
  const [historical, setHistorical] = useState<Entity>();
  const currentRev = useRef(0);
  const requestNumber = useRef(0);
  const logout = useCallback(() => {
    sessionStorage.removeItem(sessionKey); setToken(''); setData(undefined); setError(''); setConnection(false);
    currentRev.current = 0; select(''); setPage('Overview'); requestNumber.current++;
  }, []);
  useEffect(() => {
    window.addEventListener('mesh-logout', logout);
    return () => window.removeEventListener('mesh-logout', logout);
  }, [logout]);
  const refresh = useCallback(async () => {
    if (!token) return;
    const ordinal = ++requestNumber.current;
    try {
      const snapshot = await api<Snapshot>(token, 'dashboard');
      if (ordinal !== requestNumber.current) return;
      setData(snapshot); setFresh(new Date()); setError('');
      currentRev.current = Math.max(currentRev.current, snapshot.workspace.rev);
    } catch (reason) {
      if (ordinal === requestNumber.current) setError((reason as Error).message);
    }
  }, [token]);
  useEffect(() => {
    if (!token) return;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let ws: WebSocket | undefined;
    const connect = () => {
      if (stopped) return;
      const opened = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/stream');
      ws = opened;
      opened.onopen = () => opened.send(JSON.stringify({
        type: 'subscribe', token, focus: [], after: currentRev.current, dashboard: true,
      }));
      opened.onmessage = event => {
        const message = JSON.parse(event.data);
        if (message.type === 'ready') setConnection(true);
        if (message.type === 'events') {
          currentRev.current = Math.max(currentRev.current, message.through);
          opened.send(JSON.stringify({ type: 'ack', through: message.through }));
          if (message.events.length) void refresh();
        }
        if (message.code === 'cursor_ahead') currentRev.current = 0;
      };
      opened.onclose = () => {
        if (!stopped) { setConnection(false); retry = setTimeout(connect, 2000); }
      };
    };
    void refresh().then(connect);
    const timer = setInterval(() => void refresh(), 15000);
    return () => { stopped = true; ws?.close(); clearTimeout(retry); clearInterval(timer); };
  }, [token, refresh]);
  const open = (key: string) => {
    setHistorical(undefined);
    select(key);
    if (key && data && !data.entities.some(item => item.id === key)) {
      void api<{ history: Entity[] }>(token, 'explore?id=' + encodeURIComponent(key) + '&limit=1')
        .then(result => setHistorical(result.history[0])).catch(reason => setError(reason.message));
    }
  };
  if (!token) return <div className="sign-in"><Brand /><h1>Open your workspace</h1>
    <p>Run this command in an enrolled Git checkout, then open the session link it prints.</p>
    <div className="command"><Command size={16} /><code>consensus dashboard</code></div>
  </div>;
  const entity = data?.entities.find(item => item.id === selected) ?? (historical?.id === selected ? historical : undefined);
  const inspectFromOtherPage = (key: string) => { open(key); setPage('Knowledge graph'); };
  const tasks = data?.entities.filter(node => node.kind === 'task') ?? [];
  return <div className="shell">
    <aside className="sidebar"><Brand />
      <div className="workspace-label"><span className="workspace-mark"><Boxes size={18} /></span>
        <div><b>{data?.workspace.name ?? 'Workspace'}</b><small>{data ? human(data.role) + ' access' : 'Loading workspace'}</small></div></div>
      <nav aria-label="Workspace">{navigation.map(([item, Icon]) =>
        <button key={item} aria-current={page === item ? 'page' : undefined} onClick={() => { setPage(item); select(''); }}><Icon size={18} /><span>{item}</span></button>)}</nav>
      <div className="side-bottom"><button onClick={logout}><LogOut size={17} />End session</button></div>
    </aside>
    <div className="body">
      <header className="topbar"><span>{data?.workspace.name ?? 'Workspace'}<ChevronRight size={14} /><b>{page}</b></span>
        <Badge tone={connection ? 'teal' : 'slate'}>{connection ? 'Live connection' : 'Reconnecting'}</Badge></header>
      <main>
        <div className="page-head"><div><h1>{page === 'Overview' ? 'Workspace overview' : page}</h1>
          {data && <p>{page === 'Overview' ? 'Track shared plans, implementations and agent activity.' : ({
            'Knowledge graph': 'Inspect dependencies, provenance and revisions.',
            Tasks: 'Review task ownership and planned work.',
            Activity: 'Inspect synchronization, freshness and context requests.',
            Workspace: 'Manage people, roles and invitations.',
          })[page]}</p>}</div>
          {data && page === 'Overview' && data.role === 'owner' && <button className="primary" onClick={() => setPage('Workspace')}><Plus size={17} />Invite developer</button>}
        </div>
        {error && <p className="error" role="alert">{error} <button onClick={() => void refresh()}>Retry</button></p>}
        {!data && !error && <div className="loading" role="status">Loading workspace…</div>}
        {data && page === 'Overview' && <>
          <dl className="metrics">
            <div><dt><GitPullRequestArrow size={16} />Planned tasks</dt><dd>{number(tasks.filter(node => node.state === 'planned').length)}</dd></div>
            <div><dt><Check size={16} />Implemented tasks</dt><dd>{number(tasks.filter(node => node.state === 'implemented').length)}</dd></div>
            <div><dt><Users size={16} />Recent developers</dt><dd>{data.members.filter(member => online(member.last_seen)).length}<span> / {data.members.length}</span></dd></div>
            <div><dt><CircleAlert size={16} />Open conflicts</dt><dd className={data.conflicts.length ? 'alert-value' : ''}>{data.conflicts.length}</dd></div>
          </dl>
          <div className="overview-grid"><div className="stack">
            <Panel title="Knowledge graph" trailing={<button className="text-button" onClick={() => setPage('Knowledge graph')}>Open graph <ArrowRight size={15} /></button>}>
              <Graph entities={data.entities} selected={selected} select={open} /></Panel>
            {entity && <Inspector key={entity.id} data={data} token={token} entity={entity} select={open} close={() => select('')} />}
            <Panel title="Open conflicts"><Conflicts conflicts={data.conflicts} select={open} /></Panel>
          </div><div className="stack">
            <Panel title="Sync activity" trailing={<button className="text-button" onClick={() => setPage('Activity')}>View all <ArrowRight size={15} /></button>}>
              <ActivityList data={data} select={inspectFromOtherPage} compact /></Panel>
            <Panel title="Developers & agents"><MemberList data={data} /></Panel>
          </div></div>
        </>}
        {data && page === 'Knowledge graph' && <div className={'graph-page ' + (entity ? 'has-inspector' : '')}>
          <Panel title="Project entities" trailing={<span className="rev">Revision {data.workspace.rev}</span>}>
            <Graph entities={data.entities} selected={selected} select={open} /></Panel>
          {entity && <Inspector key={entity.id} data={data} token={token} entity={entity} select={open} close={() => select('')} />}
        </div>}
        {data && page === 'Tasks' && <div className="stack"><Tasks data={data} select={inspectFromOtherPage} />
          <Panel title="Open conflicts"><Conflicts conflicts={data.conflicts} select={inspectFromOtherPage} /></Panel></div>}
        {data && page === 'Activity' && <div className="overview-grid">
          <Panel title="Recent events" trailing={<span className="rev">Revision {data.workspace.rev}</span>}><ActivityList data={data} select={inspectFromOtherPage} /></Panel>
          <div className="stack"><Analytics data={data} /><Panel title="Context freshness"><div className="measure"><dl>
            <div><dt>Workspace revision</dt><dd>r{data.workspace.rev}</dd></div>
            <div><dt>Last confirmed</dt><dd>{fresh && date(fresh.toISOString())}</dd></div>
            <div><dt>Stale contract conflicts</dt><dd>{data.conflicts.filter(item => item.type === 'stale').length}</dd></div>
          </dl></div></Panel></div>
        </div>}
        {data && page === 'Workspace' && <Workspace token={token} data={data} refresh={refresh} />}
        {data && <footer><Link size={14} />Workspace revision <code>r{data.workspace.rev}</code></footer>}
      </main>
    </div>
  </div>;
}

createRoot(document.getElementById('root')!).render(<Dashboard />);
