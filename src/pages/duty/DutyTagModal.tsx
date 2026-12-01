import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Modal from '../../components/Modal';
import { dutyPostKind } from '../../utils/dutyRoleEdits';

// 标签类型：值班长 → 巡检区域 → 保洁 → 做表 → 休息 → 跨组/交换。
export type DutyTagKind = 'leader' | 'patrol' | 'cleaning' | 'report' | 'rest' | 'cross' | 'swap' | 'on';

export interface DutyTagPerson {
  name: string;
  tags: Array<{ label: string; kind: DutyTagKind }>;
}

type DutyTag = DutyTagPerson['tags'][number];

// 同类型标签固定在同一位置，不随表格列序或写入顺序变化。
const TAG_RANK: Record<DutyTagKind, number> = {
  leader: 0, patrol: 1, cleaning: 2, report: 3, rest: 4, cross: 5, swap: 6, on: 7,
};

export const sortDutyTags = <T extends { kind: DutyTagKind }>(tags: T[]): T[] =>
  [...tags].sort((a, b) => TAG_RANK[a.kind] - TAG_RANK[b.kind]);

// 只有岗位表的岗位标签（巡检区域 / 保洁 / 做表 / 休息）可以拖动和改名：
// 值班长、跨组、交换、当班由排班数据推导，改它们会与排班表冲突。
const EDITABLE: DutyTagKind[] = ['patrol', 'cleaning', 'report', 'rest'];
const HOLD_MS = 450;
const MOVE_TOLERANCE = 8;

interface DutyTagModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  persons: DutyTagPerson[];
  onClose: () => void;
  /** 把某人的标签移给另一人；返回 true 表示已写入。 */
  onMoveTag?: (fromPerson: string, label: string, toPerson: string) => boolean;
  /** 修改某人的标签文字（仅当天）；返回 true 表示已写入。 */
  onRenameTag?: (person: string, label: string, nextLabel: string) => boolean;
}

// 班组卡片点击后的「按姓名分组标签」弹窗：同一人的巡检、做表、休息、跨组等标签集中展示。
const DutyTagModal: React.FC<DutyTagModalProps> = ({
  open, title, subtitle, persons, onClose, onMoveTag, onRenameTag,
}) => {
  // 关闭时父组件会立刻清空 persons，但 Modal 还有淡出动画，
  // 因此这里缓存最后一次打开时的内容，避免弹窗未消失内容先变空。
  const [cached, setCached] = useState({ title, subtitle, persons });
  const [list, setList] = useState<DutyTagPerson[]>(persons);
  const [drag, setDrag] = useState<{ person: string; label: string } | null>(null);
  const [ghost, setGhost] = useState<{ label: string; kind: DutyTagKind; x: number; y: number } | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ person: string; label: string } | null>(null);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState('');
  const pressRef = useRef<{ person: string; tag: DutyTag; mode: 'hold' | 'drag' | null; timer: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setCached({ title, subtitle, persons });
    setList(persons);
    setDrag(null);
    setGhost(null);
    setHover(null);
    setEditing(null);
    setNotice('');
  }, [open, title, subtitle, persons]);

  useEffect(() => () => {
    if (pressRef.current) window.clearTimeout(pressRef.current.timer);
  }, []);

  const editable = !!onMoveTag || !!onRenameTag;
  const canDrag = (tag: DutyTag) => !!onMoveTag && EDITABLE.includes(tag.kind);
  const canRename = (tag: DutyTag) => !!onRenameTag && EDITABLE.includes(tag.kind);

  /** 指针位置落在哪个人的标签行上（跨行拖动时的落点判断）。 */
  const hitPerson = (x: number, y: number) => {
    const element = document.elementFromPoint(x, y) as HTMLElement | null;
    return element?.closest('[data-tag-person]')?.getAttribute('data-tag-person') || null;
  };

  const moveTag = (fromPerson: string, tag: DutyTag, toPerson: string) => {
    if (fromPerson === toPerson) return;
    if (!onMoveTag?.(fromPerson, tag.label, toPerson)) {
      setNotice('未移动：对方已有同名标签，或当天没有可编辑的岗位划分');
      return;
    }
    // 本地同步一份视图，避免依赖父组件快照而看不到即时结果。
    setList((prev) => prev.map((person) => {
      if (person.name === fromPerson) {
        return { ...person, tags: person.tags.filter((item) => !(item.label === tag.label && item.kind === tag.kind)) };
      }
      if (person.name === toPerson) {
        return { ...person, tags: [...person.tags, tag] };
      }
      return person;
    }));
    setNotice(`已把「${tag.label}」移给 ${toPerson}`);
  };

  const commitEdit = () => {
    if (!editing) return;
    const next = draft.trim();
    const { person, label } = editing;
    setEditing(null);
    setDraft('');
    if (!next || next === label) return;
    if (!onRenameTag?.(person, label, next)) {
      setNotice('未修改：当天没有可编辑的岗位划分');
      return;
    }
    const kind = dutyPostKind(next) as DutyTag['kind'];
    setList((prev) => prev.map((item) => (item.name === person
      ? { ...item, tags: item.tags.map((tag) => (tag.label === label ? { label: next, kind } : tag)) }
      : item)));
    setNotice(`已把「${label}」改为「${next}」`);
  };

  const startPress = (event: React.PointerEvent, person: string, tag: DutyTag) => {
    if (!canDrag(tag) && !canRename(tag)) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const state: { person: string; tag: DutyTag; mode: 'hold' | 'drag' | null; timer: number } = {
      person, tag, mode: 'hold', timer: 0,
    };
    pressRef.current = state;
    if (canRename(tag)) {
      state.timer = window.setTimeout(() => {
        if (state.mode !== 'hold') return;
        state.mode = null;
        setEditing({ person, label: tag.label });
        setDraft(tag.label);
      }, HOLD_MS);
    }
    const finish = (moveEvent: PointerEvent) => {
      window.clearTimeout(state.timer);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', cancel);
      pressRef.current = null;
      setHover(null);
      setGhost(null);
      if (state.mode !== 'drag') return;
      setDrag(null);
      const to = hitPerson(moveEvent.clientX, moveEvent.clientY);
      if (to) moveTag(person, tag, to);
    };
    const cancel = () => {
      window.clearTimeout(state.timer);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', cancel);
      pressRef.current = null;
      setDrag(null);
      setGhost(null);
      setHover(null);
    };
    const move = (moveEvent: PointerEvent) => {
      if (state.mode === 'hold'
        && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > MOVE_TOLERANCE) {
        if (!canDrag(tag)) return;
        state.mode = 'drag';
        window.clearTimeout(state.timer);
        setDrag({ person, label: tag.label });
        setGhost({ label: tag.label, kind: tag.kind, x: moveEvent.clientX, y: moveEvent.clientY });
      }
      if (state.mode === 'drag') {
        moveEvent.preventDefault();
        setGhost({ label: tag.label, kind: tag.kind, x: moveEvent.clientX, y: moveEvent.clientY });
        setHover(hitPerson(moveEvent.clientX, moveEvent.clientY));
      }
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', cancel);
  };

  const view = open
    ? { title, subtitle, persons: list }
    : { title: cached.title, subtitle: cached.subtitle, persons: cached.persons };

  return (
    <>
    <Modal open={open} onClose={onClose} className="w-full max-w-md rounded-2xl shadow-2xl overflow-hidden max-h-[80vh] flex flex-col">
      <div className="flex items-center justify-between px-5 py-3 border-b border-gray-100 dark:border-gray-700">
        <div className="min-w-0">
          <h2 className="text-base font-semibold dark:text-white truncate">{view.title}</h2>
          {view.subtitle && <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{view.subtitle}</p>}
          {editable && (
            <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">拖动岗位标签可移给他人，长按标签可改文字</p>
          )}
        </div>
        <button onClick={onClose} aria-label="关闭人员标签" className="w-8 h-8 flex-shrink-0 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-gray-400">
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
        </button>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-2">
        {notice && (
          <p role="status" className="text-xs text-blue-600 dark:text-blue-400">{notice}</p>
        )}
        {view.persons.length === 0 && <p className="text-center text-sm text-gray-500 dark:text-gray-400 py-6">当天暂无可显示的人员标签</p>}
        {view.persons.map((person) => {
          // 「当班」属于默认状态，不在弹窗里重复展示。
          const tags = sortDutyTags(person.tags.filter((tag) => tag.kind !== 'on'));
          const isTarget = hover === person.name && drag?.person !== person.name;
          return (
            <div
              key={person.name}
              data-tag-person={person.name}
              className="duty-tag-person"
              style={isTarget ? { outline: '2px solid var(--day-accent, #3b82f6)', outlineOffset: 1 } : undefined}
            >
              <span className="duty-tag-person-name">{person.name}</span>
              {tags.length > 0 && (
                <span className="duty-tag-list">
                  {tags.map((tag, index) => {
                    const editingThis = editing?.person === person.name && editing.label === tag.label;
                    const draggingThis = drag?.person === person.name && drag.label === tag.label;
                    if (editingThis) {
                      return (
                        <input
                          key={`${tag.label}-${index}`}
                          autoFocus
                          value={draft}
                          aria-label={`修改${person.name}的标签文字`}
                          onChange={(e) => setDraft(e.target.value)}
                          onBlur={commitEdit}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') { e.preventDefault(); commitEdit(); }
                            if (e.key === 'Escape') { e.preventDefault(); setEditing(null); setDraft(''); }
                          }}
                          className="duty-tag"
                          style={{ minWidth: '4.5em', width: `${Math.max(4.5, draft.length + 1)}em`, padding: '2px 6px', outline: 'none' }}
                        />
                      );
                    }
                    return (
                      <span
                        key={`${tag.label}-${index}`}
                        className={`duty-tag duty-tag--${tag.kind}`}
                        title={EDITABLE.includes(tag.kind) ? '拖动可移给他人，长按可改文字' : undefined}
                        onPointerDown={(event) => startPress(event, person.name, tag)}
                        style={{
                          touchAction: canDrag(tag) || canRename(tag) ? 'none' : undefined,
                          cursor: canDrag(tag) ? 'grab' : undefined,
                          opacity: draggingThis ? 0.35 : 1,
                          transform: draggingThis ? 'scale(0.96)' : undefined,
                          transition: 'opacity 120ms ease, transform 120ms ease',
                          userSelect: 'none',
                        }}
                      >
                        {tag.label}
                      </span>
                    );
                  })}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </Modal>
    {ghost && open && typeof document !== 'undefined' && createPortal(
      <div
        aria-hidden="true"
        className={`duty-tag duty-tag--${ghost.kind}`}
        style={{
          position: 'fixed',
          left: ghost.x,
          top: ghost.y,
          transform: 'translate(-50%, -50%) scale(1.06)',
          pointerEvents: 'none',
          zIndex: 80,
          boxShadow: '0 8px 20px rgba(15, 23, 42, 0.28)',
          opacity: 0.96,
        }}
      >
        {ghost.label}
      </div>,
      document.body,
    )}
    </>
  );
};

export default DutyTagModal;
