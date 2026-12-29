import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Modal from '../../components/Modal';
import { useToast } from '../../hooks/useToast';
import { dutyPostKind } from '../../utils/dutyRoleEdits';

import { sortDutyTags, type DutyTagKind, type DutyTagPerson } from '../../utils/dutyTags';
export { sortDutyTags, type DutyTagKind, type DutyTagPerson } from '../../utils/dutyTags';
type DutyTag = DutyTagPerson['tags'][number];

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
  /** 勾选需要巡检的人员后，按值班规则权重重新分配巡检标签；返回更新后的人员列表。 */
  onAssignPatrol?: (checked: string[]) => DutyTagPerson[] | null;
  /** 共享值班表且当前不是管理员：操作只提交管理员审核，更改后通过 toast 提示等待批准。 */
  approvalRequired?: boolean;
  patrolRulesReady?: boolean;
}

// 班组卡片点击后的「按姓名分组标签」弹窗：同一人的巡检、做表、休息、跨组等标签集中展示。
const DutyTagModal: React.FC<DutyTagModalProps> = ({
  open, title, subtitle, persons, onClose, onMoveTag, onRenameTag, onAssignPatrol, approvalRequired, patrolRulesReady = true,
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
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [editEnabled, setEditEnabled] = useState(false);
  const pressRef = useRef<{ person: string; tag: DutyTag; mode: 'hold' | 'drag' | null; timer: number } | null>(null);
  const wasOpen = useRef(false);
  const { showSuccess, showWarning } = useToast();

  useEffect(() => {
    if (!open) { wasOpen.current = false; return; }
    const fresh = !wasOpen.current;
    wasOpen.current = true;
    setCached({ title, subtitle, persons });
    setList(persons);
    setChecked(new Set(persons.filter(person => person.tags.some(tag => tag.kind === 'patrol' && tag.label !== '辅助巡检') && !person.tags.some(tag => tag.kind === 'leader')).map(person => person.name)));
    setDrag(null);
    setGhost(null);
    setHover(null);
    setEditing(null);
    if (fresh) {
      setEditEnabled(false);
    }
  }, [open, title, subtitle, persons]);

  useEffect(() => () => {
    if (pressRef.current) window.clearTimeout(pressRef.current.timer);
  }, []);

  const toggleEdit = () => {
    setEditEnabled((prev) => {
      if (prev) {
        setEditing(null);
        setDraft('');
        setDrag(null);
        setGhost(null);
        setHover(null);
      }
      return !prev;
    });
  };

  const canDrag = (tag: DutyTag) => editEnabled && !!onMoveTag && EDITABLE.includes(tag.kind);
  const canRename = (tag: DutyTag) => editEnabled && !!onRenameTag && EDITABLE.includes(tag.kind);

  const togglePatrol = (person: string, next: boolean) => {
    if (!onAssignPatrol || !editEnabled) return;
    if (list.find(item => item.name === person)?.tags.some(tag => tag.kind === 'leader')) {
      showWarning('值班长不参与自动巡检分配');
      return;
    }
    if (!patrolRulesReady) {
      showWarning('值班规则加载中，请稍后重试');
      return;
    }
    const nextChecked = new Set(checked);
    if (next) nextChecked.add(person); else nextChecked.delete(person);
    const order = list.map(item => item.name).filter(name => nextChecked.has(name));
    const updated = onAssignPatrol(order);
    if (!updated) {
      showWarning('未修改：当天没有可编辑的岗位划分');
      return;
    }
    setChecked(nextChecked);
    setList(updated);
    showSuccess(approvalRequired
      ? (next
          ? `已提交管理员审核：把 ${person} 加入巡检，等待批准后生效`
          : `已提交管理员审核：把 ${person} 移出巡检，等待批准后生效`)
      : (next ? `已把 ${person} 加入巡检，按规则权重重新分配` : `已把 ${person} 移出巡检，按规则权重重新分配`));
  };

  /** 指针位置落在哪个人的标签行上（跨行拖动时的落点判断）。 */
  const hitPerson = (x: number, y: number) => {
    const element = document.elementFromPoint(x, y) as HTMLElement | null;
    return element?.closest('[data-tag-person]')?.getAttribute('data-tag-person') || null;
  };

  const moveTag = (fromPerson: string, tag: DutyTag, toPerson: string) => {
    if (fromPerson === toPerson) return;
    if (!onMoveTag?.(fromPerson, tag.label, toPerson)) {
      showWarning('未移动：对方已有同名标签，或当天没有可编辑的岗位划分');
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
    showSuccess(approvalRequired
      ? `已提交管理员审核：把「${tag.label}」移给 ${toPerson}，等待批准后生效`
      : `已把「${tag.label}」移给 ${toPerson}`);
  };

  const commitEdit = () => {
    if (!editing) return;
    const next = draft.trim();
    const { person, label } = editing;
    setEditing(null);
    setDraft('');
    if (!next || next === label) return;
    if (!onRenameTag?.(person, label, next)) {
      showWarning('未修改：当天没有可编辑的岗位划分');
      return;
    }
    const kind = dutyPostKind(next) as DutyTag['kind'];
    setList((prev) => prev.map((item) => (item.name === person
      ? { ...item, tags: item.tags.map((tag) => (tag.label === label ? { label: next, kind } : tag)) }
      : item)));
    showSuccess(approvalRequired
      ? `已提交管理员审核：把「${label}」改为「${next}」，等待批准后生效`
      : `已把「${label}」改为「${next}」`);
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
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          <button
            type="button"
            onClick={toggleEdit}
            aria-pressed={editEnabled}
            aria-label={editEnabled ? '退出编辑' : '开启编辑'}
            title={editEnabled ? '退出编辑' : '开启编辑'}
            className={`w-8 h-8 flex items-center justify-center rounded-lg transition-colors ${editEnabled
              ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/40 dark:text-blue-300'
              : 'text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700'}`}
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
          </button>
          <button onClick={onClose} aria-label="关闭人员标签" className="w-8 h-8 flex-shrink-0 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-gray-400">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
          </button>
        </div>
      </div>
      <div
        className="flex-1 min-h-0 overflow-y-auto p-4 space-y-2"
        style={{
          '--duty-name-col': `${Math.max(39 + (onAssignPatrol ? 18 : 0), ...view.persons.map(person => [...person.name].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 255 ? 13 : 7.5), 0) + (onAssignPatrol ? 18 : 0)))}px`,
        } as React.CSSProperties}
      >
        {view.persons.length === 0 && <p className="text-center text-sm text-gray-500 dark:text-gray-400 py-6">当天暂无可显示的人员标签</p>}
        {view.persons.map((person) => {
          // 「当班」属于默认状态，不在弹窗里重复展示。
          const tags = sortDutyTags(person.tags.filter((tag) => tag.kind !== 'on'));
          const isTarget = hover === person.name && drag?.person !== person.name;
          const isLeader = person.tags.some((tag) => tag.kind === 'leader');
          return (
            <div
              key={person.name}
              data-tag-person={person.name}
              className={`duty-tag-person${onAssignPatrol ? ' duty-tag-person--patrol' : ''}`}
              style={isTarget ? { outline: '2px solid var(--day-accent, #3b82f6)', outlineOffset: 1 } : undefined}
            >
              {onAssignPatrol ? (
                isLeader ? (
                  <span className="duty-tag-person-name duty-tag-person-name--toggle duty-tag-person-name--locked" title="值班长不参与自动巡检分配">
                    <span className="duty-tag-person-text">
                      {[...person.name].map((char, index) => (
                        <span key={index} className="duty-tag-person-char">{char}</span>
                      ))}
                    </span>
                  </span>
                ) : (
                  <label className={`duty-tag-person-name duty-tag-person-name--toggle${editEnabled ? '' : ' duty-tag-person-name--locked'}`}>
                    <input
                      type="checkbox"
                      className="duty-tag-patrol-check"
                      checked={checked.has(person.name)}
                      disabled={!editEnabled}
                      aria-label={`${person.name} 需要巡检`}
                      onChange={(event) => togglePatrol(person.name, event.target.checked)}
                    />
                    <span className="duty-tag-person-text">
                      {[...person.name].map((char, index) => (
                        <span key={index} className="duty-tag-person-char">{char}</span>
                      ))}
                    </span>
                  </label>
                )
              ) : (
                <span className="duty-tag-person-name">{person.name}</span>
              )}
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
                        title={canDrag(tag) || canRename(tag) ? '拖动可移给他人，长按可改文字' : undefined}
                        onPointerDown={editEnabled ? (event) => startPress(event, person.name, tag) : undefined}
                        style={{
                          touchAction: canDrag(tag) || canRename(tag) ? 'none' : undefined,
                          cursor: canDrag(tag) ? 'grab' : undefined,
                          opacity: draggingThis ? 0.35 : 1,
                          transform: draggingThis ? 'scale(0.96)' : undefined,
                          transition: 'opacity 120ms ease, transform 120ms ease',
                          userSelect: editEnabled ? 'none' : undefined,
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
