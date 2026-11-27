import cytoscape, { type Core, type ElementDefinition, type StylesheetStyle } from 'cytoscape';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Focus, Minus, Plus, Search } from 'lucide-react';
import type { Entity } from '../../core/model.js';

const styles: StylesheetStyle[] = [
  { selector: 'node', style: {
    shape: 'round-rectangle', width: 'label', height: 28, padding: '8px', label: 'data(label)', 'font-size': 14,
    'font-family': 'system-ui', 'font-weight': 600, color: '#173044', 'text-valign': 'center', 'text-halign': 'center',
    'background-color': '#e4f5ee', 'border-color': '#72a897', 'border-width': 1, 'text-max-width': '160px', 'text-wrap': 'ellipsis',
  } },
  { selector: 'node.planned', style: { 'background-color': '#fff1d9', 'border-color': '#b78645' } },
  { selector: 'node.contract', style: { shape: 'cut-rectangle' } },
  { selector: 'node.system', style: { 'background-color': '#e8eef7', 'border-color': '#8b9fb9' } },
  { selector: 'node.selected', style: { 'border-width': 3, 'border-color': '#007f73' } },
  { selector: 'edge', style: {
    width: 1.25, 'line-color': '#8fa1aa', 'target-arrow-color': '#8fa1aa', 'target-arrow-shape': 'triangle',
    'curve-style': 'bezier', 'arrow-scale': 0.75,
  } },
];

export function Graph({ entities, selected, select }: { entities: Entity[]; selected?: string; select: (entity: string) => void }) {
  const [query, search] = useState('');
  const [filter, setFilter] = useState('all');
  const host = useRef<HTMLDivElement>(null);
  const graph = useRef<Core>(null);
  const action = useRef(select);
  action.current = select;
  const normalized = query.trim().toLowerCase();
  const visible = useMemo(() => {
    const matches = entities.filter(entity => (filter === 'all' || entity.state === filter) &&
      (!normalized || (entity.title + ' ' + entity.id).toLowerCase().includes(normalized)));
    const prioritized = ['task', 'contract', 'component', 'decision', 'file', 'symbol', 'agent', 'developer'];
    matches.sort((a, b) => prioritized.indexOf(a.kind) - prioritized.indexOf(b.kind));
    return matches.slice(0, 160);
  }, [entities, normalized, filter]);
  const topology = JSON.stringify(visible.map(({ id, title, kind, source, state, owner, edges }) => ({ id, title, kind, source, state, owner, edges })));
  useEffect(() => {
    if (!host.current) return;
    const nodes: Pick<Entity, 'id' | 'title' | 'kind' | 'source' | 'state' | 'owner' | 'edges'>[] = JSON.parse(topology);
    const ids = new Set(nodes.map(node => node.id));
    const elements: ElementDefinition[] = nodes.map(node => ({
      data: { id: node.id, label: node.title }, classes: [node.state, node.kind, node.source],
    }));
    for (const node of nodes) {
      const developer = 'developer:' + node.owner;
      if (node.source === 'declared' && ids.has(developer)) {
        elements.push({ data: { id: 'owner|' + node.id, source: developer, target: node.id } });
      }
      node.edges.forEach((edge, index) => {
        if (node.id !== edge.to && ids.has(edge.to)) {
          elements.push({ data: { id: 'link|' + node.id + '|' + index, source: node.id, target: edge.to } });
        }
      });
    }
    const cy = cytoscape({ container: host.current, elements, style: styles, minZoom: 0.15, maxZoom: 2.3,
      layout: { name: nodes.length > 45 ? 'grid' : 'breadthfirst', directed: true, padding: 30, spacingFactor: 1.3 } });
    if (nodes.length && cy.zoom() > 1.25) {
      cy.zoom(1.25);
      cy.center();
    } else if (nodes.length && cy.width() < 500 && cy.zoom() < .75) {
      cy.zoom(.75);
      const task = cy.nodes('.task').first();
      cy.center(task.length ? task : undefined);
    }
    cy.on('tap', 'node', event => action.current(event.target.id()));
    const resize = new ResizeObserver(() => cy.resize());
    resize.observe(host.current);
    graph.current = cy;
    return () => { resize.disconnect(); cy.destroy(); graph.current = null; };
  }, [topology]);
  useEffect(() => {
    graph.current?.nodes().removeClass('selected');
    if (selected) graph.current?.getElementById(selected).addClass('selected');
  }, [selected, topology]);
  const zoom = (multiplier: number) => {
    const cy = graph.current;
    if (cy) cy.zoom({ level: cy.zoom() * multiplier, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } });
  };
  return <>
    <div className="graph-tools">
      <label className="search"><Search size={15} /><input aria-label="Search graph" placeholder="Find an entity…" value={query} onChange={e => search(e.target.value)} /></label>
      <select aria-label="Filter graph by state" value={filter} onChange={e => setFilter(e.target.value)}><option value="all">All states</option><option value="planned">Planned</option><option value="implemented">Implemented</option></select>
      <select aria-label="Inspect a graph entity" value={selected ?? ''} onChange={e => action.current(e.target.value)}><option value="">Inspect an entity</option>
        {visible.map(item => <option value={item.id} key={item.id}>{item.title}</option>)}</select>
    </div>
    <div className="graph-canvas">
      {visible.length ? <div ref={host} className="cy" aria-hidden="true" /> : <div className="empty graph-empty">
        {entities.length ? 'No entities match these filters.' : 'Your graph will appear when an agent declares an intent or the bridge reports a Git commit.'}</div>}
      {visible.length > 0 && <div className="graph-controls">
        <button title="Zoom in" aria-label="Zoom in" onClick={() => zoom(1.2)}><Plus size={16} /></button>
        <button title="Zoom out" aria-label="Zoom out" onClick={() => zoom(0.83)}><Minus size={16} /></button>
        <button title="Fit graph" aria-label="Fit graph" onClick={() => graph.current?.fit(undefined, 32)}><Focus size={16} /></button>
      </div>}
    </div>
    <div className="graph-footer"><span><i className="dot teal" />Implemented</span><span><i className="dot amber" />Planned</span>
      <span><i className="dot slate" />Workspace</span><span className="graph-count">{visible.length} shown · {entities.length} total</span></div>
  </>;
}
