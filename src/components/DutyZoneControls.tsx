import './DutyZoneControls.css';
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from 'react';
import DutyParentZone from './DutyParentZone';
import { insertParentZone, assignDutyTag, newDutyRuleId, zoneRows, type DutyRules } from '../utils/dutyRules';

function useZoneTree(zones: DutyRules['zones']) {
  const [expanded, setExpanded] = useState(new Set<string>());
  const tree = useMemo(() => zoneRows(zones), [zones]);
  const visible = useMemo(() => {
    let hiddenBelow = Infinity;
    return tree.filter(row => {
      if (row.depth > hiddenBelow) return false;
      hiddenBelow = expanded.has(row.zone.id) ? Infinity : row.depth;
      return true;
    });
  }, [tree, expanded]);
  function toggle(id: string, expand = false) {
    setExpanded(previous => {
      const next = new Set(previous);
      if (expand || !next.has(id)) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  return { visible, expanded, toggle };
}


type Props = { rules: DutyRules; patch: (change: (current: DutyRules) => DutyRules) => void };
type Ordinary = NonNullable<DutyRules['tagLibrary']>[number];
const kinds = { patrol: '巡检', report: '做表', cleaning: '保洁', rest: '休息' };

export function TagLibrary({ rules, patch, addZone }: Props & { addZone: (parent?: string, name?: string) => void }) {
  const [kind, setKind] = useState<keyof typeof kinds>('patrol');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const library = rules.tagLibrary ?? [];
  function add() {
    const label = name.trim();
    if (!label) return setError('请填写标签名称');
    if (kind === 'patrol') addZone(undefined, label);
    else {
      if (library.some(t => t.kind === kind && t.name.trim() === label)) return setError('已有同名同类标签');
      const item = { id: newDutyRuleId(), name: label, kind };
      patch(r => ({ ...r, tagLibrary: [...(r.tagLibrary ?? []), item] }));
    }
    setName('');
    setError('');
  }
  function edit(id: string, change?: Partial<Ordinary>) {
    patch(r => ({ ...r, tagLibrary: r.tagLibrary?.flatMap(t => t.id !== id ? [t] : change ? [{ ...t, ...change }] : []) }));
  }
  return <div className="tag-library">
    <div className="tag-line">
      <select aria-label="新增标签类型" value={kind} onChange={e => { setKind(e.target.value as typeof kind); setError(''); }}>
        {Object.entries(kinds).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
      </select>
      <input aria-label="新增标签名称" placeholder="输入标签名称" maxLength={200} value={name}
        onChange={e => { setName(e.target.value); setError(''); }}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); add(); } }} />
      <button type="button" onClick={add}>添加标签</button>
    </div>
    {error && <small role="alert">{error}</small>}
    {!!library.length && <details><summary>其他岗位标签 · {library.length}</summary>
      <div className="tag-library-items">{library.map(t => <div key={t.id} className="tag-line">
        <select aria-label="岗位类型" value={t.kind} onChange={e => edit(t.id, { kind: e.target.value as Ordinary['kind'] })}>
          {Object.entries(kinds).filter(([k]) => k !== 'patrol').map(([k,v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <input aria-label="岗位标签名称" maxLength={200} value={t.name} onChange={e => edit(t.id, { name: e.target.value })} />
        <button type="button" className="danger" onClick={() => {
          if (window.confirm('删除「' + t.name + '」并取消白班、夜班对它的引用？')) edit(t.id);
        }}>删除</button>
      </div>)}</div>
    </details>}
  </div>;
}

export function ShiftTags({ rules, side, patch }: Props & { side: 'white' | 'night' }) {
  const [drag, setDrag] = useState<{ x: number; y: number; label: string; over: boolean }>();
  const start = useRef<{ x: number; y: number; moved: boolean }>();
  const drop = useRef<HTMLDivElement>(null);
  const selected = rules.shifts[side];
  const used = new Set(selected.map(t => t.zoneId ? 'zone:' + t.zoneId : 'tag:' + t.tagId));
  const [expanded, setExpanded] = useState(new Set<string>());
  type Choice = { key: string; name: string; detail: string; path: string; children: Choice[] };
  const { choices, paths, labels } = useMemo(() => {
    const names = new Map<string, number>();
    const paths = new Map<string, string>();
    const labels = new Map<string, string>();
    for (const z of rules.zones) names.set(z.name, (names.get(z.name) ?? 0) + 1);
    const choices: Choice[] = [];
    const branches = new Map<string, Choice>();
    for (const { zone, total } of zoneRows(rules.zones)) {
      const path = [paths.get(zone.parentId ?? ''), zone.name].filter(Boolean).join(' / ');
      const name = names.get(zone.name)! > 1 ? path : zone.name;
      paths.set(zone.id, path);
      labels.set(zone.id, name);
      const choice: Choice = { key: 'zone:' + zone.id, name: zone.name, detail: '巡检 · ' + Number(total.toFixed(6)), path, children: [] };
      (branches.get(zone.parentId ?? '')?.children ?? choices).push(choice);
      branches.set(zone.id, choice);
    }
    for (const t of rules.tagLibrary ?? []) choices.push({ key: 'tag:' + t.id, name: t.name, detail: kinds[t.kind], path: t.name, children: [] });
    return { choices, paths, labels };
  }, [rules.zones, rules.tagLibrary]);
  function over(x: number, y: number) {
    const box = drop.current?.getBoundingClientRect();
    return !!box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
  }
  const join = (key: string) => patch(r => assignDutyTag(r, side, key));
  function renderChoice(t: Choice, inherited = false): ReactNode {
    const parent = t.children.length > 0;
    const open = parent && expanded.has(t.key);
    const covered = inherited || used.has(t.key);
    return <div key={t.key} className={open ? 'tag-branch is-open' : 'tag-branch'}>
      <div className="tag-pair">
        {parent && <button type="button" className="tag-toggle" aria-expanded={open}
          aria-label={(open ? '收起' : '展开') + t.name} onClick={() => setExpanded(current => {
            const next = new Set(current);
            if (next.has(t.key)) next.delete(t.key);
            else next.add(t.key);
            return next;
          })}>{open ? '▾' : '▸'}</button>}
        <button type="button" title={t.path} disabled={covered}
        onPointerDown={e => {
          if (!e.isPrimary || e.button !== 0) return;
          start.current = { x: e.clientX, y: e.clientY, moved: false };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => {
          if (!start.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          if (!start.current.moved && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) < 5) return;
          start.current.moved = true;
          setDrag({ x: e.clientX, y: e.clientY, label: t.name, over: over(e.clientX, e.clientY) });
        }}
        onPointerUp={e => {
          if (start.current?.moved && over(e.clientX, e.clientY)) join(t.key);
          setDrag(undefined);
        }}
        onLostPointerCapture={() => setDrag(undefined)}
        onClick={e => { if (!e.detail || !start.current?.moved) join(t.key); }}>
        {t.name}<small>{used.has(t.key) ? '已加入' : inherited ? '上级已包含' : t.detail}</small>
      </button>
      </div>
      {open && <div className="tag-children">{t.children.map(child => renderChoice(child, covered))}</div>}
    </div>;
  }
  return <div className="shift-tags">
    <div><strong>可用标签</strong>　<small>点箭头展开下级，拖动或点选标签加入。上级包含全部子区域。</small></div>
    <div className="tag-pool">
      {choices.map(t => renderChoice(t))}
      {!choices.length && <small>请先在「添加标签」中创建标签。</small>}
    </div>
    <div ref={drop} className="tag-target" data-over={drag?.over}>
      <strong>{side === 'white' ? '白班' : '夜班'}已选 · {selected.length}</strong>
      <div className="tag-chosen">
        {selected.map(t => <button type="button" key={t.id} aria-label={'移除' + t.name}
          title={t.zoneId ? paths.get(t.zoneId) : t.name}
          onClick={() => patch(r => ({ ...r, shifts: { ...r.shifts, [side]: r.shifts[side].filter(item => item.id !== t.id) } }))}>
          {t.zoneId ? labels.get(t.zoneId) : t.name}<small>{kinds[t.kind]}</small> ×
        </button>)}
        {!selected.length && <small>将上方标签拖到这里</small>}
      </div>
    </div>
    {drag && <span className="tag-floating" style={{ left: drag.x, top: drag.y }}>{drag.label}</span>}
  </div>;
}

export function ZoneLists({ rules, patch, addZone, updateZone, removeZone }: Props & {
  addZone: (parentId: string) => void;
  updateZone: (id: string, change: Partial<DutyRules['zones'][number]>) => void;
  removeZone: (id: string) => void;
}) {
  const [editing, setEditing] = useState<string>();
  const { visible, expanded, toggle } = useZoneTree(rules.zones);
  const grid = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState({ width: 0, available: 0, rowHeight: 34 });
  useLayoutEffect(() => {
    const element = grid.current;
    if (!element) return;
    // 找到外层滚动容器，用它的剩余高度判断是否需要分栏。
    let scroll: HTMLElement | null = element.parentElement;
    while (scroll) {
      const overflowY = getComputedStyle(scroll).overflowY;
      if (overflowY === 'auto' || overflowY === 'scroll') break;
      scroll = scroll.parentElement;
    }
    const measure = () => {
      const row = element.querySelector('.zone-line') as HTMLElement | null;
      const rowHeight = row?.getBoundingClientRect().height || 34;
      const available = scroll
        ? scroll.clientHeight - (element.getBoundingClientRect().top - scroll.getBoundingClientRect().top)
        : Number.POSITIVE_INFINITY;
      const width = element.clientWidth;
      setLayout(prev => (
        Math.abs(prev.width - width) < 1 && Math.abs(prev.available - available) < 1
          && Math.abs(prev.rowHeight - rowHeight) < 0.5
          ? prev
          : { width, available, rowHeight }
      ));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (scroll) observer.observe(scroll);
    return () => observer.disconnect();
  }, [visible.length, expanded]);

  const columns = useMemo(() => {
    // 宽度最多两栏；只有单栏高度超出可视区域时才分栏，下方空间充足时保持单栏。
    const widthCapacity = Math.min(2, Math.max(1, Math.floor((layout.width + 24) / 352)));
    const neededHeight = visible.length * layout.rowHeight;
    const capacity = widthCapacity >= 2 && neededHeight > layout.available ? 2 : 1;
    if (capacity < 2 || visible.length < 2) return [{ rows: visible, path: '' }];
    // 左栏按可视高度尽量填满，超出部分整体放到右栏。
    const maxRows = Math.max(1, Math.floor(layout.available / layout.rowHeight));
    if (visible.length <= maxRows) return [{ rows: visible, path: '' }];
    const left = visible.slice(0, maxRows);
    const right = visible.slice(maxRows);
    // 右栏从某个父级中间开始时，标出所属上级路径。
    const parents = new Map(visible.map(({ zone }) => [zone.id, zone]));
    const path: string[] = [];
    let parent = right[0].zone.parentId;
    while (parent && path.length < right[0].depth) {
      const zone = parents.get(parent);
      if (!zone) break;
      path.unshift(zone.name);
      parent = zone.parentId;
    }
    return [
      { rows: left, path: '' },
      { rows: right, path: path.join(' / ') },
    ];
  }, [layout, visible]);

  return <div className="zone-scroll">
    <div className="zone-columns" ref={grid} style={{ gridTemplateColumns: `repeat(${Math.max(1, columns.length)}, minmax(0, 1fr))` }}>
      {columns.map(({ rows, path }) => <div className="zone-branch" key={rows[0].zone.id}>
        {path && <div className="zone-continuation" title={path}>{path}（续）</div>}
        {rows.map(({ zone, depth, childCount, total }) => {
          const id = zone.id;
          const parent = !!childCount;
          return <div key={id} data-zone={id}>
            <div className="zone-line" data-parent={parent} style={{ paddingLeft: `calc(${Math.min(depth, 4)} * var(--zone-indent, 10px))` }}>
              <div className="zone-label">
                {parent ? <button type="button" aria-expanded={expanded.has(id)}
                  aria-label={(expanded.has(id) ? '折叠' : '展开') + zone.name}
                  onClick={() => toggle(id)}>{expanded.has(id) ? '▾' : '▸'}</button>
                  : depth > 0 && <span aria-hidden="true">└</span>}
                <input value={zone.name} title={zone.name} aria-label="区域名称"
                  onChange={e => updateZone(id, { name: e.target.value })} />
              </div>
              {parent ? <strong title="下属末级区域总权重">总重 {Number(total.toFixed(6))}</strong>
                : <label>权重<input type="number" min={0} step="any" aria-label="权重" value={zone.weight ?? ''}
                    onChange={e => updateZone(id, { weight: e.target.value === '' ? undefined : Number(e.target.value) })} /></label>}
              <button type="button" aria-expanded={editing === id} title="选择或新建上级区域"
                onClick={() => setEditing(editing === id ? undefined : id)}>上级</button>
              <button type="button" title="加子区域" onClick={() => { toggle(id, true); addZone(id); }}>加子区</button>
              <button type="button" className="danger" aria-label={'删除区域 ' + zone.name} title="删除区域" onClick={() => removeZone(id)}>
                <span>删除</span>
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
                </svg>
              </button>
            </div>
            {editing === id && <div className="zone-edit">
              <DutyParentZone zones={rules.zones} zone={zone}
                onSelect={parentId => {
                  if (parentId) toggle(parentId, true);
                  updateZone(id, { parentId });
                  setEditing(undefined);
                }}
                onCreate={newParent => {
                  toggle(newParent.id, true);
                  patch(r => ({ ...r, zones: insertParentZone(r.zones, id, newParent) }));
                  setEditing(undefined);
                }} />
            </div>}
          </div>;
        })}
      </div>)}
    </div>
  </div>;
}
