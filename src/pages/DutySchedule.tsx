import DutyNavigation from '../components/DutyNavigation';
import { DutyCalendarDay } from '../components/DutyCalendarDay';
import { formatDate, calendarGroups, calendarDays, dutySections, dutyPeople, weeklyPlan, groupDrillsByBadge } from '../utils/dutyCalendar';
import React, { useCallback, useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useBackNavigation } from '../hooks/useBackNavigation';
import { useLocation, useNavigate } from 'react-router-dom';
import { useDutyScheduleStore } from '../store/dutyScheduleStore';
import { useDataSourceStore } from '../store/dataSourceStore';
import { DutyShift, DutyShiftType, DutyRoleAssignment, DutyDrill, DutySchedule as DutyScheduleData, DutyRules } from '../types';
import { useSafeArea } from '../hooks/useSafeArea';
import { useToast } from '../hooks/useToast';
import { useLongPress } from '../hooks/useLongPress';
import { useHorizontalSwipe } from '../hooks/useHorizontalSwipe';
import Modal from '../components/Modal';
import DrillEditModal from './duty/DrillEditModal';
import RoleEditModal from './duty/RoleEditModal';
import DutyTagModal, { DutyTagPerson } from './duty/DutyTagModal';
import { applyDutyRoleEdits, dutyPostKind, normalizeRolePersonOrder, postLabel, roleShiftCategory, sortRolePosts, RoleNameChange } from '../utils/dutyRoleEdits';
import SwapPersonnelModal from './duty/SwapPersonnelModal';
import { fetchDutyIndex, checkDutyStatus } from '../utils/dutyScheduleIndex';
import { downloadPublishedDuty } from '../utils/publishedDuty';
import { mergePublishedDuty, sameDutyContent } from '../utils/dutyAutoUpdate';
import { assertSourceAvailable, sourceRequest } from '../utils/dataSourceRequest';
import { DutyHeading, DutyPersonChip } from '../components/DutyPeople';
import { balancePatrol, displayedDutyRole, markRoleChanges, whitePatrolRoles, whitePatrolRows } from '../utils/dutyRuleInference';
import { aggregatePatrolTags, normalizeDutyRules, preferDutyRules, zoneIdForLabel } from '../utils/dutyRules';
import { sortDutyTags } from '../utils/dutyTags';
import { parseDutyExcelFile, parseJsonDutyText, isRestShiftText, DutyParseResult } from '../utils/dutyParsers';
import { generateDutyForecast } from '../utils/dutyForecast';
import { countPendingDutyApprovals } from '../utils/dutyApprovalComparison';
import { dutyWithSharedAnnotations, editedRows, preserveSharedAnnotations, sharedDutyReference } from '../utils/sharedDutyAnnotations';
import { recordDutyLogs } from '../store/dutyLogStore';
import type { DutyLogAction } from '../types';
import { DUTY_PARSER_VERSION } from '../utils/dutyParsers/types';
import { applyDutyTagColors } from '../utils/dutyTagColors';

const STORAGE_KEY_CURRENT_DUTY = 'current-duty-id';

function aggregateModalPersons(persons: DutyTagPerson[], rules: DutyRules | undefined, side: 'white' | 'night'): DutyTagPerson[] {
  const zoneOf = (label: string) => zoneIdForLabel(rules, side, label);
  return persons.map(person => ({
    name: person.name,
    tags: sortDutyTags(aggregatePatrolTags(
      person.tags.filter(tag => tag.kind !== 'on'), rules?.zones ?? [], zoneOf,
    )),
  }));
}

type DutyRuleSnapshot = { key: string; rules: DutyRules; published: boolean; revision: number; updatedAt: number; bound: boolean };
const RULE_CACHE_PREFIX = 'duty-rules-snapshot:';
const ruleSnapshotCache = new Map<string, DutyRuleSnapshot>();

function readCachedRuleSnapshot(key?: string): DutyRuleSnapshot | undefined {
  if (!key) return undefined;
  const memo = ruleSnapshotCache.get(key);
  if (memo) return memo;
  try {
    const raw = localStorage.getItem(RULE_CACHE_PREFIX + key);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<DutyRuleSnapshot>;
    if (parsed?.key !== key || !parsed.rules) return undefined;
    const snapshot = { key, rules: normalizeDutyRules(parsed.rules), published: parsed.published === true,
      revision: Number(parsed.revision) || 0, updatedAt: Number(parsed.updatedAt) || 0, bound: !!parsed.bound };
    ruleSnapshotCache.set(key, snapshot);
    return snapshot;
  } catch {
    return undefined;
  }
}

function storeRuleSnapshot(snapshot: DutyRuleSnapshot) {
  ruleSnapshotCache.set(snapshot.key, snapshot);
  try { localStorage.setItem(RULE_CACHE_PREFIX + snapshot.key, JSON.stringify(snapshot)); } catch { /* 存储不可用时保留内存缓存 */ }
}

const SHIFT_LABEL: Record<DutyShiftType, string> = {
  morning: '早班', noon: '中班', night: '晚班', allday: '全天'
};

// 班组颜色映射
const GROUP_COLOR: Record<string, string> = {
  A: 'bg-orange-700 text-white',
  B: 'bg-blue-600 text-white',
  C: 'bg-purple-700 text-white',
  D: 'bg-emerald-700 text-white'
};

const SHIFT_COLOR: Record<DutyShiftType, { badge: string; ring: string }> = {
  morning: { badge: 'bg-orange-700/90 text-white',  ring: 'ring-orange-400' },
  noon:    { badge: 'bg-blue-600/90 text-white',    ring: 'ring-blue-400' },
  night:   { badge: 'bg-purple-700/90 text-white', ring: 'ring-purple-400' },
  allday:  { badge: 'bg-emerald-700/90 text-white', ring: 'ring-emerald-400' }
};

const WEEKDAYS_CN = ['日', '一', '二', '三', '四', '五', '六'];

// 本页「小元素」局部关闭毛玻璃（不改全局样式，不影响其他页面）：
// 全局 [data-theme="immersive"] .bg-white / .dark:bg-gray-800 等规则会给每个白底元素加一层
// backdrop-filter，而本页日历格子的数量随日期数增长（最多 30+ 个）、人名标签随当日人数增长，
// 于是加载表格数据后会同时出现几十个独立模糊图层，每帧都要回读背景并重新模糊，打满移动端 GPU。
// 这里只去掉 backdrop-filter，半透明白底与细边框仍由全局规则提供，视觉几乎无差别——这些小色块
// 背后只是一层平滑渐变，18px 模糊本来就看不出差异。header / 底部导航 / 详情卡片等大块面照旧保留毛玻璃。
const NO_BLUR: React.CSSProperties = { backdropFilter: 'none', WebkitBackdropFilter: 'none' };


// 只在实际溢出时滚动；两份等宽内容按精确像素距离循环，宽屏不显示重复副本。
const DrillMarquee: React.FC<{ text: string; badge?: DutyDrill['badge']; onClick: () => void }> = ({ text, badge, onClick }) => {
  const ref = useRef<HTMLButtonElement>(null);
  const viewportRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [metrics, setMetrics] = useState({ overflow: false, distance: 0 });

  useEffect(() => {
    const viewport = viewportRef.current;
    const label = textRef.current;
    if (!viewport || !label) return;
    const measure = () => {
      const width = label.getBoundingClientRect().width;
      const next = { overflow: width > viewport.clientWidth + 1, distance: width + 32 };
      setMetrics(previous => previous.overflow === next.overflow && Math.abs(previous.distance - next.distance) < 0.5 ? previous : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(label);
    return () => observer.disconnect();
  }, [text, badge?.text]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const label = badge ? `${badge.text} ${text}` : text;
  return (
    <button
      type="button"
      ref={ref}
      className="duty-drill"
      onClick={onClick}
      title={label}
      aria-label={label}
    >
      {badge && (
        <span
          className="duty-drill-badge"
          style={{ color: badge.color, borderColor: badge.border, backgroundColor: badge.background }}
        >{badge.text}</span>
      )}
      <span ref={viewportRef} className="duty-drill-viewport">
        <span className={`duty-drill-track ${metrics.overflow ? 'duty-drill-track--scroll' : ''}`}
          style={{
            '--duty-scroll-distance': `${metrics.distance}px`,
            animationDuration: `${Math.max(8, metrics.distance / 28)}s`,
            animationPlayState: visible ? 'running' : 'paused',
          } as React.CSSProperties}>
          <span className="duty-drill-copy"><span ref={textRef}>{text}</span></span>
          {metrics.overflow && <span className="duty-drill-copy" aria-hidden="true">{text}</span>}
        </span>
      </span>
    </button>
  );
};

interface RemoteDutyInfo {
  name: string; filename: string; downloadUrl: string; sha: string; sourceId?: string;
  source: 'system' | 'user'; exists: boolean; hasUpdate: boolean;
  downloading: boolean; progress: number;
}

// 详情面板分组:某班次类别(白/夜)下的当班班组及其成员

const DutySchedule: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const safeArea = useSafeArea();
  const { showSuccess, showError, showInfo } = useToast();
  const { duties, loadDuties, importDuty, importDutyWithSha, updateDuty, applyRemoteDuty, deleteDuty, resolveSharedDutyConflict } = useDutyScheduleStore();
  const isLoaded = useDutyScheduleStore((s) => s.isLoaded);
  // 修改审批入口只给登录的管理员看，未登录或普通成员保持默认的四个 tab。
  const adminBase = useDataSourceStore(s => s.account?.role === 'admin' && s.account.token ? s.account.base ?? s.url : undefined);
  const isAdmin = useDataSourceStore(s => s.account?.role === 'admin' && !!s.account.token);

  // 直接以 localStorage 记忆的当前值班表 id 初始化（而非挂载后再异步 set），
  // 这样首帧就能命中数据，避免每次切回值班表 tab 先渲染一帧「空态」再跳变到完整布局的闪动
  const [currentDutyId, setCurrentDutyId] = useState<string | null>(() => localStorage.getItem(STORAGE_KEY_CURRENT_DUTY));
  const [editBasis, setEditBasis] = useState<DutyScheduleData>();
  const [showDutySheet, setShowDutySheet] = useState(false);

  const now = new Date();
  const [viewYear, setViewYear] = useState(() => now.getFullYear());
  const [viewMonth, setViewMonth] = useState(() => now.getMonth());
  const [selectedDate, setSelectedDate] = useState<string | null>(() => formatDate(now));
  const [calendarExpanded, setCalendarExpanded] = useState(false);
  // 收起动画期间继续渲染整月格子，动画结束后再切回单周，避免日历瞬间消失。
  const [calendarCollapsing, setCalendarCollapsing] = useState(false);
  const calendarGridRef = useRef<HTMLDivElement>(null);
  const calendarStartHeight = useRef<number>();
  const lastExpandedRef = useRef(calendarExpanded);
  const calendarAnimationRef = useRef<Animation | null>(null);
  // 收起动画结束后再把视图月份对齐到选中日期，避免动画中途切换日期/月份造成闪屏。
  const pendingViewSyncRef = useRef(false);

  const [showAddModal, setShowAddModal] = useState(false);

  const [showForecastModal, setShowForecastModal] = useState(false);
  const [forecastEndDate, setForecastEndDate] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-12-31`;
  });

  // 演练详情弹窗
  const [drillModalItems, setDrillModalItems] = useState<DutyDrill[] | null>(null);
  const openDrillModal = (items: DutyDrill[]) => {
    setDrillModalItems(items);
  };
  const closeDrillModal = () => {
    setDrillModalItems(null);
  };

  // 长按日历格 → 操作面板（内容改写 / 人员交换 / 岗位改写）
  const [longPressDate, setLongPressDate] = useState<string | null>(null);
  const [showActionPanel, setShowActionPanel] = useState(false);
  const [drillEditOpen, setDrillEditOpen] = useState(false);
  const [swapOpen, setSwapOpen] = useState(false);
  const [swapPickTarget, setSwapPickTarget] = useState(false);
  const showFullMonth = calendarExpanded || swapPickTarget;
  const [swapTargetDate, setSwapTargetDate] = useState<string | null>(null);
  const [roleEditOpen, setRoleEditOpen] = useState(false);
  // 班组卡片点击后按姓名分组展示的全部标签
  const [tagModal, setTagModal] = useState<{
    title: string; subtitle: string;
    date: string; group: string; category: 'white' | 'night';
  } | null>(null);
  // 名单缓存：切换日期、自动同步或导入重算导致数据短暂为空时沿用上一次名单，
  // 避免班组卡片的名单区在数据就绪前被卸载，闪出「无名单」空态。
  const rosterCacheRef = useRef(new Map<string, DutyTagPerson[]>());

  const showCalendarDate = (date: Date) => {
    setSelectedDate(formatDate(date));
    setViewYear(date.getFullYear());
    setViewMonth(date.getMonth());
  };

  const longPressHandlers = useLongPress({
    onLongPress: (e, target) => {
      calendarSwipe.cancel();
      const d = target?.dataset.date;
      if (d) {
        setSwapPickTarget(false);
        setSwapTargetDate(null);
        showCalendarDate(new Date(`${d}T00:00:00`));
        setLongPressDate(d);
        setShowActionPanel(true);
      }
    },
    onClick: (e) => {
      const el = e.currentTarget as HTMLElement;
      const d = el.dataset.date;
      if (!d) return;
      if (swapPickTarget) {
        // 人员交换待选换入目标：直接点选已有日历上有排班的日期，只对该日期对应的班组进行交换
        if (d === longPressDate || !shiftsByDate.has(d)) return;
        setSwapTargetDate(d);
        setSelectedDate(d);
        setSwapPickTarget(false);
        setSwapOpen(true);
      } else {
        showCalendarDate(new Date(`${d}T00:00:00`));
      }
    },
  });

  // 内容改写：替换 longPressDate 当天的演练条目
  const handleSaveDrills = (date: string | null, rows: DutyDrill[]) => {
    if (!currentDuty || !date) return;
    const basis = editBasis ?? currentDuty;
    const updates = {
      drills: [...(basis.drills || []).filter((d) => d.date !== date), ...rows.map((r) => ({ ...r, date }))]
    };
    updateDuty(currentDuty.id, updates, basis);
    logEdit('drills', '内容改写', `${date} 演练条目`, basis, updates);
    setDrillEditOpen(false);
    setLongPressDate(null);
    showSuccess(approvalRequired ? '演练修改已提交管理员审核，等待批准' : sharedReference ? '演练修改已保存，正在同步' : '演练内容已更新');
  };

  // 岗位改写：替换 longPressDate 当天的岗位划分
  const handleSaveRoles = (date: string | null, roles: DutyRoleAssignment[], renames: RoleNameChange[]) => {
    if (!currentDuty || !date) return;
    const basis = editBasis ?? currentDuty;
    const updates = {
      roles: applyDutyRoleEdits(basis.roles || [], date, roles, renames).map(row => {
        const old = basis.roles?.find(r => r.date === row.date && r.group === row.group && roleShiftCategory(r.shiftType) === roleShiftCategory(row.shiftType));
        if (!old || old === row) return row;
        const marked = markRoleChanges(old, row);
        return marked.manualFields.length ? recordRoleEdit(basis, old, row) : old;
      })
    };
    updateDuty(currentDuty.id, updates, basis);
    logEdit('roles', '岗位改写', `${date} 岗位划分`, basis, updates);
    setRoleEditOpen(false);
    setLongPressDate(null);
    showSuccess(approvalRequired ? '岗位修改已提交管理员审核，等待批准' : sharedReference ? '岗位修改已保存，正在同步' : '岗位划分已更新');
  };

  // 标签拖动：把某人当天的岗位标签移给同班组另一人，原持有人若当天没有岗位则显示为「当班」。
  // 只改当天这一条岗位记录，不做全表改名。
  // 无法识别的历史整行调整继续按整行保存，避免后续一次编辑清掉之前的人工岗位。
  const recordRoleEdit = (basis: NonNullable<typeof currentDuty>, before: DutyRoleAssignment, after: DutyRoleAssignment) => {
    const key = 'role/' + before.date + '/' + before.group + '/' + roleShiftCategory(before.shiftType);
    const shared = basis.sharedAnnotations;
    if (!before.manualFields && (basis.localDutyEdits?.[key] || shared?.snapshot?.entries[key]
      || shared?.pending.some(batch => batch.changes[key]))) return after;
    return markRoleChanges(before, after);
  };

  const latestEffectiveDuty = () => {
    const id = currentDuty?.id ?? storedDuty?.id;
    const fromStore = id ? useDutyScheduleStore.getState().getDuty(id) : undefined;
    const latestStored = fromStore ?? storedDuty;
    return {
      stored: latestStored,
      duty: latestStored ? dutyWithSharedAnnotations(latestStored) : currentDuty,
      id,
    };
  };

  const resolveRoleForEdit = (
    date: string, group: string, shiftType: 'white' | 'night',
    latest: ReturnType<typeof latestEffectiveDuty>,
  ): DutyRoleAssignment | undefined => {
    const { stored, duty } = latest;
    if (!duty) return undefined;
    const roles = normalizeRolePersonOrder(duty.roles || []);
    const exact = roles.find(role => role.date === date && role.group === group
      && roleShiftCategory(role.shiftType) === shiftType);
    const legacy = roles.filter(role => role.date === date && role.group === group);
    const original = exact ?? (legacy.length === 1 ? legacy[0] : undefined);
    if (!stored || !dutyRules || !rulesPublished) return original;
    const dayShifts = duty.shifts.filter(shift => shift.date === date && shift.group);
    const sections = dutySections(dayShifts, roles, date);
    const section = sections.find(item => item.onDutyGroup === group && item.shiftType === shiftType);
    const present = section?.members.length ? section.members
      .filter(m => m.origin !== 'rest' && !isRestShiftText(m.shift.tasks[0]))
      .map(m => m.shift.personInCharge?.trim() ?? '').filter(Boolean) : undefined;
    return displayedDutyRole(dutyRules, group, shiftType, date, present, original, duty);
  };

  // 标签拖动：把某人当天的岗位标签移给同班组另一人，原持有人若当天没有岗位则显示为「当班」。
  // 只改当天这一条岗位记录，不做全表改名。
  const applyRolePatch = (
    date: string, group: string, category: 'white' | 'night',
    patch: (role: DutyRoleAssignment) => DutyRoleAssignment | null,
    log?: { action: DutyLogAction; actionLabel: string; detail: string },
  ): boolean => {
    const latest = latestEffectiveDuty();
    if (!latest.id || !latest.duty) return false;
    const target = resolveRoleForEdit(date, group, category, latest) ?? findRole(date, group, category);
    if (!target) return false;
    const basis = latest.duty;
    const patched = patch(target);
    if (!patched) return false;
    const next = recordRoleEdit(basis, target, patched);
    const roles = (basis.roles || []).map((role) => (
      role.date === target.date && role.group === target.group
        && roleShiftCategory(role.shiftType) === roleShiftCategory(target.shiftType)
        ? next
        : role
    ));
    if (!roles.includes(next)) roles.push(next);
    const updates = { roles };
    updateDuty(latest.id, updates, basis);
    if (log) logEdit(log.action, log.actionLabel, log.detail, basis, updates);
    return true;
  };

  const zoneSubtree = (label: string): Set<string> | undefined => {
    const zone = dutyRules?.zones.find(item => item.name === label);
    if (!zone) return undefined;
    const ids = new Set<string>([zone.id]);
    for (let changed = true; changed;) {
      changed = false;
      for (const item of dutyRules?.zones ?? []) {
        if (item.parentId && ids.has(item.parentId) && !ids.has(item.id)) {
          ids.add(item.id);
          changed = true;
        }
      }
    }
    return ids;
  };

  const handleMoveDutyTag = (fromPerson: string, label: string, toPerson: string): boolean => {
    if (!tagModal) return false;
    const { date, group, category } = tagModal;
    return applyRolePatch(date, group, category, (role) => {
      const postZoneId = (post: DutyRoleAssignment['posts'][number]) =>
        post.zoneId ?? zoneIdForLabel(dutyRules, category, postLabel(post.name));
      const exact = role.posts.filter((post) => post.person.trim() === fromPerson && postLabel(post.name) === label);
      let movable = exact;
      if (!exact.length) {
        // 合并显示的上级标签（如「(左)一层」）移动时，把它下面属于该人的末级巡检岗位整体移走。
        const zoneIds = zoneSubtree(label);
        if (!zoneIds) return null;
        movable = role.posts.filter((post) => post.person.trim() === fromPerson
          && zoneIds.has(postZoneId(post) ?? ''));
      }
      if (!movable.length) return null;
      const postKey = (post: DutyRoleAssignment['posts'][number]) =>
        `${postLabel(post.name)}|${postZoneId(post) ?? ''}`;
      const movableKeys = new Set(movable.map(postKey));
      if (role.posts.some((post) => post.person.trim() === toPerson
        && movableKeys.has(postKey(post)))) return null;
      const moving = new Set(movable);
      const posts = role.posts.filter((post) => !moving.has(post));
      if (role.leader?.trim() !== fromPerson && !posts.some(post => post.person.trim() === fromPerson)) {
        posts.push({ person: fromPerson, name: '' });
      }
      return { ...role, posts: sortRolePosts([...posts, ...movable.map(post => ({ ...post, person: toPerson }))]) };
    }, {
      action: 'move-tag',
      actionLabel: '标签拖动',
      detail: `${date} ${group || '长白班'} ${category === 'night' ? '夜班' : '白班'}：把「${label}」从 ${fromPerson} 移给 ${toPerson}`,
    });
  };

  const handleRenameDutyTag = (person: string, label: string, nextLabel: string): boolean => {
    if (!tagModal) return false;
    const { date, group, category } = tagModal;
    const name = nextLabel.trim();
    if (!name) return false;
    return applyRolePatch(date, group, category, (role) => {
      const postZoneId = (post: DutyRoleAssignment['posts'][number]) =>
        post.zoneId ?? zoneIdForLabel(dutyRules, category, postLabel(post.name));
      const exactIndex = role.posts.findIndex((post) => post.person.trim() === person && postLabel(post.name) === label);
      let indices: number[] = exactIndex >= 0 ? [exactIndex] : [];
      if (!indices.length) {
        const zoneIds = zoneSubtree(label);
        if (zoneIds) indices = role.posts.flatMap((post, index) => (
          post.person.trim() === person && zoneIds.has(postZoneId(post) ?? '') ? [index] : []
        ));
      }
      if (!indices.length) return null;
      const indexSet = new Set(indices);
      const nextZone = dutyRules?.zones.find(zone => zone.name === name);
      const posts = role.posts.map((post, i) => (indexSet.has(i)
        ? { ...post, name, kind: dutyPostKind(name), zoneId: nextZone?.id }
        : post));
      return { ...role, posts: sortRolePosts(posts) };
    }, {
      action: 'rename-tag',
      actionLabel: '标签改名',
      detail: `${date} ${group || '长白班'} ${category === 'night' ? '夜班' : '白班'}：把 ${person} 的「${label}」改为「${name}」`,
    });
  };

  // 勾选需要巡检的人员后，按值班规则权重重新分配巡检标签；未勾选的人保留做表/保洁/休息等非巡检标签。
  const handleAssignPatrol = (checked: string[]): DutyTagPerson[] | null => {
    if (!tagModal || !dutyRules) return null;
    const latest = latestEffectiveDuty();
    if (!latest.id || !latest.duty) return null;
    const basis = latest.duty;
    const { date, group, category } = tagModal;
    const target = resolveRoleForEdit(date, group, category, latest) ?? findRole(date, group, category);
    if (!target) return null;
    const leader = target.leader?.trim();
    const checkedNames = checked.filter((name, index) => name.trim() !== leader && checked.indexOf(name) === index);
    const days = (Date.parse(date) - Date.parse(dutyRules.rotation.anchorDate || date)) / 86400000;
    const round = Number.isFinite(days) ? Math.max(0, Math.floor(days / Math.max(1, dutyRules.rotation.groupOrder.length))) : 0;
    const previousPatrolPosts = target.posts.filter(post =>
      post.zoneId && (post.kind ?? dutyPostKind(post.name)) === 'patrol');
    // 白班主巡检/辅助巡检的固定顺序取自发布底表，不能用已按轮换排序的计算结果反推，
    // 否则点击辅助巡检时会与服务台预览拿到的固定份额不一致。
    const sourceRoles = normalizeRolePersonOrder(basis.sourceRoles ?? basis.roles ?? []);
    const sourceMatches = sourceRoles.filter(role => role.date === date && role.group === group);
    const sourceRole = sourceMatches.find(role => roleShiftCategory(role.shiftType) === category)
      ?? (sourceMatches.length === 1 ? sourceMatches[0] : undefined);
    const whiteRoles = category === 'white' ? whitePatrolRoles(sourceRole ?? target) : { main: [], assist: [] };
    const rows = category === 'white'
      ? whitePatrolRows(dutyRules, category, checkedNames, round, whiteRoles.main, whiteRoles.assist)
      : balancePatrol(dutyRules, category, checkedNames, round, previousPatrolPosts);
    const assigned = new Map(rows.map(row => [row.person, row.tags.map((name, i) => ({ name, zoneId: row.zoneIds[i] }))]));
    const posts: DutyRoleAssignment['posts'] = target.posts.filter(post =>
      post.name && ((post.kind ?? dutyPostKind(post.name)) !== 'patrol' || postLabel(post.name) === '辅助巡检'));
    for (const person of checkedNames) {
      for (const tag of assigned.get(person) ?? []) {
        posts.push({ person, name: tag.name, kind: 'patrol', zoneId: tag.zoneId });
      }
    }
    // 被取消勾选的人如果原本只有巡检标签，仍保留在名单里（空岗位名显示为当班）。
    const kept = new Set(posts.map(post => post.person.trim()));
    for (const post of target.posts) {
      const person = post.person.trim();
      if (!person || kept.has(person) || checkedNames.includes(person) || leader === person) continue;
      posts.push({ person, name: '' });
      kept.add(person);
    }
    const next = recordRoleEdit(basis, target, { ...target, posts: sortRolePosts(posts) });
    const roles = (basis.roles || []).map(role => (
      role.date === target.date && role.group === target.group
        && roleShiftCategory(role.shiftType) === roleShiftCategory(target.shiftType) ? next : role
    ));
    if (!roles.includes(next)) roles.push(next);
    const updates = { roles };
    updateDuty(latest.id, updates, basis);
    logEdit('patrol', '巡检勾选', `${date} ${group || '长白班'} ${category === 'night' ? '夜班' : '白班'}：巡检人员 ${checkedNames.join('、') || '（无）'}`, basis, updates);
    const sections = dutySections(basis.shifts.filter(shift => shift.date === date && shift.group),
      normalizeRolePersonOrder(basis.roles || []), date);
    const section = sections.find(item => item.onDutyGroup === group && item.shiftType === category) ?? {
      shiftType: category, onDutyGroup: group, groupShiftType: next.shiftType, members: [],
    } as Parameters<typeof dutyPeople>[0];
    return aggregateModalPersons(dutyPeople(section, next, dutyRules), dutyRules, category);
  };

  // 人员交换：整体替换班次列表（swapPersonnel 已在弹窗内完成对调）

  const handleApplySwap = (newShifts: DutyShift[]) => {
    if (!currentDuty) return;
    const basis = editBasis ?? currentDuty;
    const updates = { shifts: newShifts };
    updateDuty(currentDuty.id, updates, basis);
    logEdit('swap', '人员交换', `${longPressDate || ''} 与 ${swapTargetDate || ''} 人员交换`, basis, updates);
    setSwapOpen(false);
    setLongPressDate(null);
    setSwapTargetDate(null);
    setSwapPickTarget(false);
    showSuccess(approvalRequired ? '人员交换已提交管理员审核，等待批准' : sharedReference ? '人员交换已保存，正在同步' : '人员交换成功');
  };

  // 推算未来排班弹窗
  const closeForecastModal = () => {
    setShowForecastModal(false);
  };

  // 删除确认弹窗
  const closeDeleteModal = () => {
    setShowDeleteModal(false);
    setDutyToDelete(null);
  };

  const importFileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<string>('');
  const [importPreview, setImportPreview] = useState<DutyParseResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  // 下载面板作为本页内的二级视图，用路由 state 表示：
  // 打开时 navigate 一条带标记的历史记录，系统返回键 / 面板返回按钮都只需回退一条，
  // 从而先回到值班表主视图（值班表 tab），而不是直接离开本页退回上一个 tab 或退出应用。
  const showDownloadPanel = (location.state as { downloadPanel?: boolean } | null)?.downloadPanel === true;
  const openDownloadPanel = () => {
    navigate('/duty', { state: { downloadPanel: true } });
  };
  const closeDownloadPanel = useBackNavigation('/duty');
  const remoteRequestPending = useRef(false);
  const [remoteDuties, setRemoteDuties] = useState<RemoteDutyInfo[]>([]);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);

  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [dutyToDelete, setDutyToDelete] = useState<string | null>(null);

  // 仅当 store 尚未从存储恢复时才重载；已加载则直接复用已有数据，
  // 避免每次切回值班表 tab 都重新异步读取并触发 duties 引用变化 → 多一次布局重排
  useEffect(() => {
    if (!isLoaded) loadDuties();
  }, [loadDuties, isLoaded]);
  useEffect(() => {
    const stored = localStorage.getItem(STORAGE_KEY_CURRENT_DUTY);
    if (stored && duties.some((d) => d.id === stored)) {
      setCurrentDutyId(stored);
    } else if (duties.length > 0) {
      setCurrentDutyId(duties[0].id);
      localStorage.setItem(STORAGE_KEY_CURRENT_DUTY, duties[0].id);
    } else {
      setCurrentDutyId(null);
    }
  }, [duties]);


  // 兜底：首帧 currentDutyId 尚未经 effect 校正时，直接回退到第一张值班表，
  // 避免「空态 → 完整布局」的跳变闪动（effect 随后会把 currentDutyId 校正并写回 localStorage）
  const storedDuty = duties.find((d) => d.id === currentDutyId) || duties[0];
  const sharedReference = sharedDutyReference(storedDuty?.sourceFilename);
  const shared = storedDuty?.sharedAnnotations;
  const pendingApprovals = useMemo(() => countPendingDutyApprovals(storedDuty), [storedDuty]);
  const pendingSync = shared?.pending.reduce((total, batch) =>
    batch.submitted ? total : total + Object.keys(batch.changes).length, 0) ?? 0;
  const currentDuty = useMemo(() => storedDuty && dutyWithSharedAnnotations(storedDuty), [storedDuty]);
  // 共享值班表且当前不是管理员：所有编辑都只提交管理员审核，不直接生效。
  const approvalRequired = !!sharedReference && !isAdmin;

  // 记录一次值班表编辑操作：共享表非管理员记为待审批，其余记为已生效。
  const logEdit = (
    action: DutyLogAction, actionLabel: string, detail: string,
    basis: DutyScheduleData, updates: Partial<DutyScheduleData>,
  ) => {
    if (!storedDuty) return;
    const changes = [...editedRows(basis, updates)].map(([key, edit]) => ({ key, before: edit.before, after: edit.value }));
    if (!changes.length) return;
    const shared = !!sharedReference;
    const pending = shared && !isAdmin;
    const keys = new Set(changes.map(change => change.key));
    const pendingBatches = useDutyScheduleStore.getState().getDuty(storedDuty.id)?.sharedAnnotations?.pending ?? [];
    const batchId = pending
      ? [...pendingBatches].reverse().find(batch => !batch.submitted
          && Object.keys(batch.changes).some(key => keys.has(key)))?.id
      : undefined;
    recordDutyLogs({
      dutyId: storedDuty.id, dutyName: storedDuty.name, action, actionLabel, detail,
      changes, status: pending ? 'pending' : 'applied', shared, batchId,
    });
  };

  // 旧版规则只合并标签，显式发布后的规则同时参与巡检分配。
  const [ruleSnapshot, setRuleSnapshot] = useState<DutyRuleSnapshot>();
  const ruleKey = storedDuty?.sourceFilename;
  const rulesReference = sharedDutyReference(storedDuty?.sourceFilename);
  const cachedRuleSnapshot = useMemo(() => readCachedRuleSnapshot(ruleKey), [ruleKey]);
  const activeRuleSnapshot = ruleSnapshot?.key === ruleKey ? ruleSnapshot
    : cachedRuleSnapshot?.key === ruleKey ? cachedRuleSnapshot : undefined;
  const dutyRules = activeRuleSnapshot?.rules;
  const rulesPublished = !!activeRuleSnapshot?.published;
  const rulesService = useDataSourceStore((state) => state.sources.find(
    (source) => source.enabled && source.kind === 'service' && source.url === rulesReference?.base,
  ));
  const rulesAccount = useDataSourceStore((state) => state.account?.token);
  const rulesServiceKey = useDataSourceStore((state) => state.sources
    .filter((source) => source.enabled && source.kind === 'service')
    .map((source) => `${source.id}|${source.url}|${source.token}`).join('~'));
  // 管理页改完规则后返回本页时重取一次，否则聚合会一直停在旧规则。
  const [rulesTick, setRulesTick] = useState(0);
  useEffect(() => {
    const refresh = () => { if (document.visibilityState !== 'hidden') setRulesTick(tick => tick + 1); };
    document.addEventListener('visibilitychange', refresh);
    const timer = window.setInterval(refresh, 60000);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, []);
  useEffect(() => {
    if (!rulesReference || !ruleKey || !rulesServiceKey) { setRuleSnapshot(undefined); return; }
    const cached = readCachedRuleSnapshot(ruleKey);
    if (cached) setRuleSnapshot((prev) => prev?.key === ruleKey ? prev : cached);
    let active = true;
    let retryTimer: number | undefined;
    const retryLater = () => {
      if (!active) return;
      retryTimer = window.setTimeout(() => { if (active) setRulesTick((tick) => tick + 1); }, 8000);
    };
    const boundBase = rulesReference.base;
    const resource = rulesReference.resource;
    const candidates = useDataSourceStore.getState().sources
      .filter((source) => source.enabled && source.kind === 'service');
    // 同一份值班表可能同时出现在内置服务和本地预览服务：各自取已发布规则，
    // 按发布时间取最新，避免本地预览刚发布的规则被旧服务版本盖住。
    // 规则 GET 为公开读取，不附带账号令牌，避免失效/非管理员令牌导致读取被拒。
    let best = cached;
    const requests = candidates.map(async (source) => {
      try {
        const { status, data } = await sourceRequest<{
          rules?: Partial<DutyRules>; published?: boolean; revision?: number; updatedAt?: number;
        }>(`api/v1/duty-rules/${resource}`, {
          base: source.url, token: source.token, account: '',
        });
        if (!active || status !== 200 || !data?.rules) return false;
        const next = {
          key: ruleKey, rules: normalizeDutyRules(data.rules),
          published: data.published === true,
          revision: Number(data.revision) || 0,
          updatedAt: Number(data.updatedAt) || 0,
          bound: source.url === boundBase,
        };
        // A mirror without a rule file returns HTTP 200 and an empty revision 0.
        // Apply each usable answer immediately. A slower mirror may only improve it.
        if (!next.published && !next.rules.zones.length && !next.revision) return false;
        if (!best || preferDutyRules(next, best)) {
          best = next;
          storeRuleSnapshot(next);
          setRuleSnapshot(prev => prev?.key === next.key && prev.published === next.published
            && JSON.stringify(prev.rules) === JSON.stringify(next.rules) ? prev : next);
        }
        return true;
      } catch {
        return false;
      }
    });
    void Promise.all(requests).then(results => {
      if (active && !results.some(Boolean)) retryLater();
    });
    return () => { active = false; if (retryTimer) window.clearTimeout(retryTimer); };
  }, [ruleKey, rulesReference?.resource, rulesServiceKey, rulesAccount, rulesTick]);

  // 标签配色跟随当前值班表：表里配了 tagColors 就用表里的，没配则用软件内置默认值
  useEffect(() => {
    applyDutyTagColors(storedDuty?.tagColors);
  }, [storedDuty?.tagColors]);
  const editDrills = useMemo(() => (editBasis?.drills ?? []).filter(item => item.date === longPressDate), [editBasis, longPressDate]);
  const editRoles = useMemo(() => normalizeRolePersonOrder(editBasis?.roles ?? []).filter(item => item.date === longPressDate), [editBasis, longPressDate]);
  const todayStr = formatDate(now);

  // 每个值班表的班次/人数统计:一次遍历全部值班表,仅在 duties 变化时重算
  // (写在 render body 里会导致每次交互都对数千条 shifts 重算 map+filter+Set)
  const dutyListStats = useMemo(() => {
    const map = new Map<string, { count: number; people: number }>();
    for (const d of duties) {
      const people = new Set<string>();
      for (const s of d.shifts) {
        if (s.personInCharge) people.add(s.personInCharge);
      }
      map.set(d.id, { count: d.shifts.length, people: people.size });
    }
    return map;
  }, [duties]);

  const shiftsByDate = useMemo(() => {
    const map = new Map<string, DutyShift[]>();
    if (!currentDuty) return map;
    for (const s of currentDuty.shifts) {
      // 只保留有班组（A/B/C/D）、且非休息的班次（休不进日历格）
      if (!s.group) continue;
      if (isRestShiftText(s.tasks[0])) continue;
      if (!map.has(s.date)) map.set(s.date, []);
      map.get(s.date)!.push(s);
    }
    for (const list of map.values()) {
      list.sort((a, b) => {
        const ga = a.group || '';
        const gb = b.group || '';
        if (ga !== gb) return ga.localeCompare(gb);
        const order: Record<DutyShiftType, number> = { morning: 0, noon: 1, night: 2, allday: 3 };
        return order[a.shiftType] - order[b.shiftType];
      });
    }
    return map;
  }, [currentDuty]);

  // 详情用:保留休在内,用于标注休和跨班组调班
  const allShiftsByDate = useMemo(() => {
    const map = new Map<string, DutyShift[]>();
    if (!currentDuty) return map;
    for (const s of currentDuty.shifts) {
      if (!s.group) continue;
      if (!map.has(s.date)) map.set(s.date, []);
      map.get(s.date)!.push(s);
    }
    return map;
  }, [currentDuty]);

  // 岗位划分固定人员顺序：轮换只改变人员身上的巡检区域 / 做表 / 休息标签，
  // 人员行位置不随日期跳动（无岗位表时原样返回）。
  const fixedOrderRoles = useMemo(
    () => normalizeRolePersonOrder(currentDuty?.roles || []),
    [currentDuty]
  );

  // 岗位划分查表：优先按「日期 + 班组 + 白/夜班」精确匹配；
  // 旧数据只有一条时按「日期 + 班组」兜底，保持白夜班都能看到原有岗位划分。
  const rolesByDateGroup = useMemo(() => {
    const exact = new Map<string, DutyRoleAssignment>();
    const byGroup = new Map<string, DutyRoleAssignment[]>();
    for (const role of fixedOrderRoles) {
      exact.set(`${role.date}-${role.group}-${roleShiftCategory(role.shiftType)}`, role);
      const key = `${role.date}-${role.group}`;
      byGroup.set(key, [...(byGroup.get(key) || []), role]);
    }
    return { exact, byGroup };
  }, [fixedOrderRoles]);

  // 详情面板分组(白/夜 → 当班班组 → 成员 on/cross/rest),提取到 useMemo 避免每次渲染重算
  const selectedSections = useMemo(() => dutySections(selectedDate ? allShiftsByDate.get(selectedDate) ?? [] : [], fixedOrderRoles, selectedDate),
    [selectedDate, allShiftsByDate, fixedOrderRoles]);

  const findRole = useCallback((date: string, group: string, shiftType: 'white' | 'night') => {
    const role = rolesByDateGroup.exact.get(`${date}-${group}-${shiftType}`);
    const legacy = rolesByDateGroup.byGroup.get(`${date}-${group}`) || [];
    const original = role ?? (legacy.length === 1 ? legacy[0] : undefined);
    if (!dutyRules || !rulesPublished) return original;
    const daySections = date === selectedDate ? selectedSections
      : dutySections(allShiftsByDate.get(date) ?? [], fixedOrderRoles, date);
    const section = daySections.find(s => s.onDutyGroup === group && s.shiftType === shiftType);
    const present = section?.members.length ? section.members
      .filter(m => m.origin !== 'rest' && !isRestShiftText(m.shift.tasks[0]))
      .map(m => m.shift.personInCharge?.trim() ?? '').filter(Boolean) : undefined;
    return displayedDutyRole(dutyRules, group, shiftType, date, present, original, currentDuty);
  }, [rolesByDateGroup, dutyRules, rulesPublished, currentDuty, selectedDate, selectedSections, allShiftsByDate, fixedOrderRoles]);

  const tagModalSection = useMemo(() => {
    if (!tagModal) return undefined;
    const sections = tagModal.date === selectedDate
      ? selectedSections
      : dutySections(allShiftsByDate.get(tagModal.date) ?? [], fixedOrderRoles, tagModal.date);
    return sections.find(sec => sec.onDutyGroup === tagModal.group && sec.shiftType === tagModal.category);
  }, [tagModal, selectedDate, selectedSections, allShiftsByDate, fixedOrderRoles]);

  const tagModalPersons = useMemo(() => {
    if (!tagModal) return [] as DutyTagPerson[];
    const role = findRole(tagModal.date, tagModal.group, tagModal.category);
    const section = tagModalSection ?? (role ? {
      shiftType: tagModal.category, onDutyGroup: tagModal.group, groupShiftType: role.shiftType, members: [],
    } as Parameters<typeof dutyPeople>[0] : undefined);
    if (!section) return [] as DutyTagPerson[];
    return aggregateModalPersons(dutyPeople(section, role, dutyRules), dutyRules, tagModal.category);
  }, [tagModal, tagModalSection, findRole, dutyRules]);

  // 日历格班组字母(date → 各类别当班班组,白前夜后),提前算好供渲染查表,
  // 避免每次渲染对 42 个格子重复做 Map 统计。
  // 规则(必须与详情"当班班组"一致):
  //   对每个班次类别(白/夜),人数最多的归属组 = 当班班组 = 显示字母;
  //   跨班组来援的人不改变该类别的当班班组归属。
  // ⚠️ 统计人数时必须剔除"休",否则非当班且休的班组(5人/组)会比实际当班(4人)的班组人数多,
  //    导致 Day 1 白班被 B(5个休) 胜 D(4人),选出错的当班班组!
  //    —— shiftsByDate 构建时已过滤休和非班组数据,此处无需再调 isRestShiftText。
  const dateGroups = useMemo(() => calendarGroups(shiftsByDate), [shiftsByDate]);

  const firstOfView = formatDate(new Date(viewYear, viewMonth, 1));
  const weekAnchor = selectedDate?.slice(0, 7) === firstOfView.slice(0, 7) ? selectedDate : firstOfView;
  const displayFullMonth = showFullMonth || calendarCollapsing;
  const calendarCells = useMemo(() => calendarDays(displayFullMonth, weekAnchor, viewYear, viewMonth, todayStr),
    [displayFullMonth, weekAnchor, viewYear, viewMonth, todayStr]);

  const syncViewToSelected = () => {
    if (!selectedDate) return;
    const date = new Date(`${selectedDate}T00:00:00`);
    if (Number.isNaN(date.getTime())) return;
    if (date.getFullYear() !== viewYear || date.getMonth() !== viewMonth) {
      setViewYear(date.getFullYear());
      setViewMonth(date.getMonth());
    }
  };

  useLayoutEffect(() => {
    const changed = lastExpandedRef.current !== calendarExpanded;
    lastExpandedRef.current = calendarExpanded;
    if (!changed) return;
    const grid = calendarGridRef.current;
    const start = calendarStartHeight.current;
    calendarStartHeight.current = undefined;
    const finishCollapse = () => {
      setCalendarCollapsing(false);
      if (pendingViewSyncRef.current) {
        pendingViewSyncRef.current = false;
        syncViewToSelected();
      }
    };
    if (!grid || start === undefined || typeof grid.animate !== 'function') {
      finishCollapse();
      return;
    }
    // 收起时格子仍是整月，目标高度取单行日期格高度；展开时取整月实际高度。
    const cell = grid.querySelector('.duty-day') as HTMLElement | null;
    const end = calendarExpanded
      ? grid.getBoundingClientRect().height
      : (cell?.getBoundingClientRect().height ?? 48);
    if (start === end) {
      finishCollapse();
      return;
    }
    // 不在这里 cancel：StrictMode 会重复执行 effect，取消会让展开/收起动画只播一半。
    calendarAnimationRef.current?.cancel();
    const animation = grid.animate(
      [{ height: `${start}px`, overflow: 'hidden' }, { height: `${end}px`, overflow: 'hidden' }],
      { duration: 260, easing: 'cubic-bezier(0.2, 0, 0, 1)', fill: 'forwards' },
    );
    calendarAnimationRef.current = animation;
    animation.onfinish = () => {
      if (calendarAnimationRef.current !== animation) return;
      if (calendarExpanded) {
        // 展开结束：自然高度已等于动画终点，直接清理动画即可。
        animation.cancel();
        calendarAnimationRef.current = null;
        return;
      }
      // 收起结束：保留 forwards 填充，等 React 把格子切回单周后再取消动画，
      // 否则动画一结束会先弹回整月高度再收起，形成闪屏。
      finishCollapse();
    };
  }, [calendarExpanded, calendarCells]);

  // 收起动画结束、格子切回单周后，再取消 forwards 填充，避免高度回弹闪一下。
  useLayoutEffect(() => {
    if (calendarCollapsing || calendarExpanded) return;
    const animation = calendarAnimationRef.current;
    if (!animation) return;
    animation.cancel();
    calendarAnimationRef.current = null;
  }, [calendarCollapsing, calendarExpanded, calendarCells]);

  useEffect(() => () => {
    calendarAnimationRef.current?.cancel();
    calendarAnimationRef.current = null;
  }, []);

  // 选中日期所在自然周（ISO 周，周一→周日）的演练，供「本周演练」信息卡片展示。
  // 优先用年度计划表展开的周演练（每周通常 1-2 项，不标注班组）；
  // 没有年度计划时才回退到演练抽检明细，并按名称去重。
  const weekDrills = useMemo(() => weeklyPlan(currentDuty, selectedDate), [currentDuty, selectedDate]);

  const pageCalendar = (direction: -1 | 1) => {
    if (showFullMonth) {
      const next = new Date(viewYear, viewMonth + direction, 1);
      setViewYear(next.getFullYear());
      setViewMonth(next.getMonth());
      return;
    }
    const next = new Date(`${weekAnchor}T00:00:00`);
    next.setDate(next.getDate() + 7 * direction);
    showCalendarDate(next);
  };
  const toggleCalendar = () => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (calendarExpanded) {
      if (!reduce) {
        calendarStartHeight.current = calendarGridRef.current?.getBoundingClientRect().height;
        setCalendarCollapsing(true);
        pendingViewSyncRef.current = true;
      } else {
        syncViewToSelected();
      }
      setCalendarExpanded(false);
    } else {
      pendingViewSyncRef.current = false;
      if (!reduce) calendarStartHeight.current = calendarGridRef.current?.getBoundingClientRect().height;
      setCalendarCollapsing(false);
      setCalendarExpanded(true);
    }
  };
  const goToday = () => showCalendarDate(new Date());
  const previousPeriod = showFullMonth ? '上个月' : '上周';
  const nextPeriod = showFullMonth ? '下个月' : '下周';

  const calendarSwipe = useHorizontalSwipe({
    onSwipeLeft: () => pageCalendar(1),
    onSwipeRight: () => pageCalendar(-1),
    onMove: longPressHandlers.onPointerCancel,
  });

  const handleSelectDuty = (id: string) => {
    setCurrentDutyId(id);
    localStorage.setItem(STORAGE_KEY_CURRENT_DUTY, id);
    setShowDutySheet(false);
  };

  // ===== 导入 =====
  const handleFileSelected = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const file = files[0];
    setImporting(true);
    setImportError(null);
    setImportPreview(null);
    setImportProgress('解析中...');

    try {
      let result: DutyParseResult;
      const name = file.name.toLowerCase();
      if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
        setImportProgress('解析 Excel 矩阵排班表...');
        result = await parseDutyExcelFile(file);
      } else if (name.endsWith('.json')) {
        setImportProgress('解析 JSON 值班表...');
        const text = await file.text();
        result = parseJsonDutyText(text, file.name);
      } else {
        throw new Error('不支持的文件格式，请上传 .xlsx / .xls / .json');
      }
      setImportPreview(result);
      setImportProgress('');
    } catch (err) {
      setImportError(err instanceof Error ? err.message : '解析失败');
      showError(err instanceof Error ? err.message : '解析失败');
    } finally {
      setImporting(false);
    }
  };

  const handleConfirmImport = () => {
    if (!importPreview) return;
    const id = importDuty(importPreview.schedule);
    recordDutyLogs({
      dutyId: id, dutyName: importPreview.schedule.name, action: 'import', actionLabel: '导入值班表',
      detail: `导入「${importPreview.schedule.name}」，共 ${importPreview.preview.totalShifts} 条班次`,
      status: 'applied', shared: false,
    });
    setCurrentDutyId(id);
    localStorage.setItem(STORAGE_KEY_CURRENT_DUTY, id);

    // 导入后自动跳转到值班表数据所在的月份，并选中第一个有班次的日期
    const shifts = importPreview.schedule.shifts;
    if (shifts.length > 0) {
      const firstDate = new Date(shifts[0].date);
      if (!isNaN(firstDate.getTime())) {
        setViewYear(firstDate.getFullYear());
        setViewMonth(firstDate.getMonth());
        setSelectedDate(shifts[0].date);
      }
    }

    showSuccess(`「${importPreview.schedule.name}」导入成功！共 ${importPreview.preview.totalShifts} 条班次，${importPreview.preview.totalPeople} 人${importPreview.preview.totalDrills ? `，演练 ${importPreview.preview.totalDrills} 条` : ''}`);
    closeAddModal();
  };

  const closeAddModal = () => {
    setShowAddModal(false);
    setImportPreview(null);
    setImportError(null);
    setImportProgress('');
    if (importFileRef.current) importFileRef.current.value = '';
  };

  // ===== 推算未来排班 =====
  const handleForecast = () => {
    if (!currentDuty) {
      showError('请先导入值班表');
      return;
    }
    try {
      const result = generateDutyForecast(currentDuty.shifts, forecastEndDate, currentDuty.roles || []);
      if (result.shifts.length === 0) {
        showInfo('当前排班已覆盖到截止日期，无需推算');
        closeForecastModal();
        return;
      }
      // 生成独立记录：原有排班 + 推算的未来排班，岗位划分同样延续到推算区间
      const mergedShifts = [...currentDuty.shifts, ...result.shifts];
      const mergedRoles = [...(currentDuty.roles || []), ...result.roles];
      const id = importDuty({
        name: `${currentDuty.name}（推算至${result.endDate}）`,
        description: `推算：${result.fromDate} ~ ${result.endDate}，新增 ${result.totalDays} 天 / ${result.shifts.length} 条班次`,
        shifts: mergedShifts,
        roles: mergedRoles
      });
      recordDutyLogs({
        dutyId: id, dutyName: `${currentDuty.name}（推算至${result.endDate}）`, action: 'forecast', actionLabel: '推算未来排班',
        detail: `推算 ${result.fromDate} ~ ${result.endDate}，新增 ${result.shifts.length} 条班次`,
        status: 'applied', shared: false,
      });
      setCurrentDutyId(id);
      localStorage.setItem(STORAGE_KEY_CURRENT_DUTY, id);
      // 跳到推算起始月
      const startDate = new Date(result.fromDate);
      if (!isNaN(startDate.getTime())) {
        setViewYear(startDate.getFullYear());
        setViewMonth(startDate.getMonth());
        setSelectedDate(result.fromDate);
      }
      showSuccess(`已推算未来排班至 ${result.endDate}，新增 ${result.shifts.length} 条班次`);
      closeForecastModal();
    } catch (err) {
      showError(err instanceof Error ? err.message : '推算失败');
    }
  };

  // ===== 远程下载（优先 Gitee，失败回退 GitHub） =====
  const fetchRemoteDutyList = async () => {
    if (remoteRequestPending.current) return;
    remoteRequestPending.current = true;
    setLoadingRemote(true);
    setRemoteError(null);
    try {
      const index = await fetchDutyIndex(undefined, setRemoteError);
      if (!index) { showError('获取值班表列表失败'); return; }
      // 同一条值班表可能同时出现在多个来源（如内置服务与本地服务台返回同一份文件），
      // 这里按名称兜底合并，保证面板每个表格只出现一次，优先保留系统表。
      const byName = new Map<string, RemoteDutyInfo>();
      for (const d of index.systemDuties) {
        const s = checkDutyStatus(d.name, d.sha, d.filename, 'system', duties);
        byName.set(d.name, { sourceId: d.sourceId, name: d.name, filename: d.filename, downloadUrl: d.downloadUrl, sha: d.sha, source: 'system', exists: s.exists, hasUpdate: s.hasUpdate, downloading: false, progress: 0 });
      }
      for (const d of index.userDuties) {
        if (byName.has(d.name)) continue;
        const s = checkDutyStatus(d.name, d.sha, d.filename, 'user', duties);
        byName.set(d.name, { sourceId: d.sourceId, name: d.name, filename: d.filename, downloadUrl: d.downloadUrl, sha: d.sha, source: 'user', exists: s.exists, hasUpdate: s.hasUpdate, downloading: false, progress: 0 });
      }
      const all = [...byName.values()];
      all.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
      setRemoteDuties(all);
    } catch { setRemoteError('获取值班表列表失败'); showError('获取值班表列表失败'); }
    finally { remoteRequestPending.current = false; setLoadingRemote(false); }
  };

  useEffect(() => {
    setRemoteDuties(prev => prev.map(d => {
      const s = checkDutyStatus(d.name, d.sha, d.filename, d.source, duties);
      return { ...d, exists: s.exists, hasUpdate: s.hasUpdate };
    }));
  }, [duties]);

  const handleDownloadRemote = async (duty: RemoteDutyInfo, index: number) => {
    if (!duty.downloadUrl) { showError('下载链接不可用'); return; }
    setRemoteDuties(prev => prev.map((d, i) => i === index ? { ...d, downloading: true, progress: 0 } : d));
    showInfo(duty.hasUpdate ? `更新「${duty.name}」...` : `下载「${duty.name}」...`);
    try {
      // 优先 Gitee，失败回退 GitHub（Tauri 环境由 Rust 后端抓取，绕过 CORS）
      assertSourceAvailable(duty.sourceId, duty.downloadUrl);
      const schedule = await downloadPublishedDuty(duty);
      assertSourceAvailable(duty.sourceId, duty.downloadUrl);
      const newDuty = { ...schedule, sourceType: duty.source };
      // 与 checkDutyStatus 保持一致的匹配口径：先按来源文件名，再按名称，
      // 否则同一张表换镜像主机后会因文件名前缀不同而被当成新表重复导入。
      const localDuties = useDutyScheduleStore.getState().duties;
      const localExist = localDuties.find(d => d.sourceFilename === duty.filename)
        || localDuties.find(d => d.name === duty.name);
      if (localExist && (localExist.sourceSha !== duty.sha || localExist.locallyEdited
        || localExist.sourceFilename !== duty.filename || localExist.parsedVersion !== DUTY_PARSER_VERSION)) {
        // 自动覆盖班次，但保留用户自己改过的演练/岗位标注
        const sharedAnnotations = preserveSharedAnnotations(localExist, duty.filename);
        const merged = mergePublishedDuty({ ...localExist, sharedAnnotations }, newDuty);
        applyRemoteDuty(localExist.id, {
          ...merged,
          ...(sharedAnnotations ? { sharedAnnotations } : {}),
          // 下载即与发布版本对齐，本地改动标记随之清零，面板不再显示「有更新」
          locallyEdited: false,
          parsedVersion: DUTY_PARSER_VERSION,
          sourceFilename: duty.filename,
          sourceType: duty.source
        }, duty.sha, {
          drills: newDuty.drills,
          roles: newDuty.roles
        });
        // 索引 sha 与实际内容可能不同步（Git SHA-1 / SHA-256），这里按实际展示内容判断，
        // 内容确实没变化时不要提示「更新成功」，以免用户以为界面没刷新
        if (sameDutyContent(localExist, merged)) showInfo(`「${newDuty.name}」已是最新，无需重复下载`);
        else {
          recordDutyLogs({
            dutyId: localExist.id, dutyName: newDuty.name, action: 'download', actionLabel: '下载更新值班表',
            detail: `更新「${newDuty.name}」，本地标注已保留`, status: 'applied', shared: false, snapshot: localExist,
          });
          showSuccess(`「${newDuty.name}」更新成功，本地标注已保留`);
        }
      } else if (localExist) {
        // 已存在且无更新的记录：避免重复新建
        showInfo(`「${newDuty.name}」已是最新，无需重复下载`);
      } else {
        const id = importDutyWithSha(newDuty, duty.sha, duty.filename);
        recordDutyLogs({
          dutyId: id, dutyName: newDuty.name, action: 'download', actionLabel: '下载值班表',
          detail: `下载「${newDuty.name}」`, status: 'applied', shared: false,
        });
        handleSelectDuty(id);
        showSuccess(`「${newDuty.name}」下载成功`);
      }
      if (localExist) handleSelectDuty(localExist.id);
      setRemoteDuties(prev => prev.map((d, i) => i === index ? { ...d, downloading: false, progress: 100, exists: true, hasUpdate: false } : d));
    } catch (err) {
      setRemoteDuties(prev => prev.map((d, i) => i === index ? { ...d, downloading: false } : d));
      showError(`下载失败：${err instanceof Error ? err.message : '未知错误'}`);
    }
  };

  const handleDeleteConfirm = () => {
    if (!dutyToDelete) return;
    const target = duties.find(d => d.id === dutyToDelete);
    deleteDuty(dutyToDelete);
    if (target) {
      recordDutyLogs({
        dutyId: target.id, dutyName: target.name, action: 'delete', actionLabel: '删除值班表',
        detail: `删除「${target.name}」`, status: 'applied', shared: false, snapshot: target,
      });
    }
    if (currentDutyId === dutyToDelete) { setCurrentDutyId(null); localStorage.removeItem(STORAGE_KEY_CURRENT_DUTY); }
    showSuccess('已删除');
    closeDeleteModal();
  };

  // 下载面板是值班表页内的二级视图，历史记录由上面的 navigate('/duty', {state}) 负责，
  // 打开面板时拉取一次远程列表即可。
  useEffect(() => {
    if (!showDownloadPanel) return;
    void fetchRemoteDutyList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showDownloadPanel]);

  // 返回上一个操作页面；值班表作为默认落地页时没有上一级，退回首页。
  // 页内下载面板是路由 state 二级视图，它有自己的历史条目，关闭只回退一条落到值班表本身。
  const handleGoBack = useBackNavigation('/');

  // ===== 下载面板 =====
  const renderDownloadPanel = () => {
    return (
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900" style={{ paddingTop: safeArea.top }}>
        <header className="sticky top-0 z-10 bg-white dark:bg-gray-800 shadow border-b border-gray-200 dark:border-gray-700">
          <div className="max-w-lg mx-auto px-4 h-9 flex items-center justify-between">
            <button onClick={closeDownloadPanel} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
            </button>
            <h1 className="text-base font-semibold dark:text-white">下载值班表</h1>
            <button onClick={fetchRemoteDutyList} disabled={loadingRemote} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-50">
              <svg className={`w-5 h-5 ${loadingRemote ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
            </button>
          </div>
        </header>
        <div className="max-w-lg mx-auto px-4 py-4 space-y-3">
          {loadingRemote && <div className="text-center text-gray-500 dark:text-gray-400 py-12">加载中...</div>}
          {remoteError && !loadingRemote && (
            <div className="text-center py-12"><p className="text-red-600 dark:text-red-400 mb-3">{remoteError}</p><button onClick={fetchRemoteDutyList} className="px-4 py-2 bg-blue-500 text-white rounded-lg">重试</button></div>
          )}
          {!loadingRemote && !remoteError && remoteDuties.map((duty, idx) => {
            const needsUpdate = duty.hasUpdate;
            const upToDate = duty.exists && !needsUpdate;
            return (
              <div key={`${duty.source}:${duty.name}`} className="bg-white dark:bg-gray-800 rounded-xl shadow-sm p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <h3 className="font-medium dark:text-white truncate text-sm">{duty.name}</h3>
                    <div className="text-[11px] text-gray-500 mt-0.5">
                      {duty.source === 'system' ? '系统' : '用户'}
                      {needsUpdate && <span className="ml-2 text-orange-700 dark:text-orange-400">有更新</span>}
                      {upToDate && <span className="ml-2 text-blue-600 dark:text-blue-400">已存在</span>}
                    </div>
                  </div>
                  <button onClick={() => handleDownloadRemote(duty, idx)} disabled={duty.downloading || upToDate}
                    className={`flex-shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium ${upToDate ? 'bg-gray-200 text-gray-500 dark:bg-gray-700' : needsUpdate ? 'bg-orange-500 text-white' : 'bg-blue-500 text-white'} disabled:opacity-50`}>
                    {duty.downloading ? '下载中...' : needsUpdate ? '更新' : upToDate ? '已下载' : '下载'}
                  </button>
                </div>
              </div>
            );
          })}
          {!loadingRemote && !remoteError && remoteDuties.length === 0 && (
            <div className="text-center text-gray-500 dark:text-gray-400 py-12">暂无可下载的值班表</div>
          )}
        </div>
      </div>
    );
  };

  if (showDownloadPanel) return renderDownloadPanel();

  // ===== 主页面 =====
  const selectedDayShifts = selectedDate ? allShiftsByDate.get(selectedDate) || [] : [];
  const selectedDateObj = selectedDate ? new Date(selectedDate) : null;
  const selectedWeekday = selectedDateObj ? WEEKDAYS_CN[selectedDateObj.getDay()] : '';
  const selectedDayOfMonth = selectedDateObj ? selectedDateObj.getDate() : 0;

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900" style={{ paddingTop: safeArea.top + 36, paddingBottom: safeArea.bottom + 70 }}>
      <header className="fixed top-0 left-0 right-0 z-40 bg-white dark:bg-gray-900 border-b border-gray-100 dark:border-gray-800" style={{ paddingTop: safeArea.top }}>
        <div className="relative max-w-lg mx-auto px-4 h-9 flex items-center justify-between">
          <button onClick={handleGoBack} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 dark:text-gray-300">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
          </button>
          <button onClick={() => (duties.length > 0 ? setShowDutySheet(true) : setShowAddModal(true))}
            className="absolute left-1/2 -translate-x-1/2 max-w-[55%] flex items-center gap-1 px-2 py-1 rounded-lg text-base font-semibold text-gray-800 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-800">
            <span className="truncate">{currentDuty ? currentDuty.name : '值班表'}</span>
            {duties.length > 1 && (
              <svg className="w-4 h-4 shrink-0 text-gray-500 dark:text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
            )}
          </button>
          <div className="flex items-center gap-1">
            {adminBase && adminBase === rulesReference?.base && rulesService && (
              <button onClick={() => navigate('/duty-rules')} title="值班规则" aria-label="值班规则" className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 dark:text-gray-300">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4" /></svg>
              </button>
            )}
            <button onClick={() => setShowForecastModal(true)} title="推算未来排班" className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 dark:text-gray-300">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
            </button>
            <button onClick={() => setShowAddModal(true)} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 dark:text-gray-300">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg>
            </button>
          </div>
        </div>
      </header>

      <div className="max-w-lg mx-auto px-4 pt-1">
        {sharedReference && storedDuty && (pendingApprovals || pendingSync || shared?.error || shared?.conflict) ? (
          <div className="mb-2 border-b border-gray-200 py-2 text-xs text-gray-600 dark:border-gray-700 dark:text-gray-300">
            <div role="status">
              {shared?.conflict ? '共享标注有冲突'
                : pendingApprovals
                  ? `${pendingApprovals} 项待审批。当前显示你的修改预览，通过后才更新共享排班。`
                  : pendingSync > 0 && `${pendingSync} 项修改待同步`}
              {shared?.error && <p>{shared?.error}</p>}
            </div>
            {shared?.conflict && (
              <div className="mt-2 space-y-2">
                <p>同一处标注已有其他人修改。请选择本次冲突的处理方式。</p>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="rounded border px-2 py-1"
                    onClick={() => resolveSharedDutyConflict(storedDuty.id, false)}>采用共享版</button>
                  <button type="button" className="rounded border px-2 py-1"
                    onClick={() => resolveSharedDutyConflict(storedDuty.id, true)}>提交我的修改</button>
                </div>
              </div>
            )}
          </div>
        ) : null}
        {/* 空状态：未导入任何值班表 */}
        {!currentDuty && (
          <div className="mb-3 bg-gray-100 dark:bg-gray-800 rounded-xl p-6 text-center">
            <p className="text-gray-500 dark:text-gray-400 mb-3 text-sm">暂无值班表</p>
            <button onClick={() => setShowAddModal(true)} className="px-4 py-2 bg-blue-500 text-white rounded-lg text-sm">导入值班表</button>
          </div>
        )}

        {/* 人员交换：待选择换入目标 —— 直接在已有日历上点选当天班组 */}
        {swapPickTarget && longPressDate && (
          <div style={{ top: safeArea.top + 40 }} className="fixed left-1/2 -translate-x-1/2 z-[60] flex items-start gap-2 px-3 py-2.5 rounded-xl bg-blue-100 dark:bg-blue-950 border border-blue-300 dark:border-blue-800 shadow-md w-[calc(100%-2rem)] max-w-[30rem]">
            <div className="flex-1 min-w-0 text-xs text-blue-700 dark:text-blue-200">
              <div className="flex items-center gap-1.5 font-semibold leading-none">
                <span className="shrink-0">换出：{longPressDate}</span>
                {(dateGroups.get(longPressDate) || []).map((g) => (
                  <span key={g} className={`w-6 h-5 flex items-center justify-center rounded-md text-[10px] font-bold ${GROUP_COLOR[g] || 'bg-gray-600 text-white'}`}>{g}</span>
                ))}
              </div>
              <div className="mt-1 leading-snug whitespace-normal">→ 请点击日历上有排班的日期作为换入目标</div>
            </div>
            <button onClick={() => setSwapPickTarget(false)} className="shrink-0 px-3 py-1.5 rounded-lg bg-white/70 dark:bg-gray-800 text-xs text-gray-600 dark:text-gray-300 border border-blue-200 dark:border-blue-700">
              取消
            </button>
          </div>
        )}

        {/* 人员交换聚焦遮罩：日历区域与顶部盒子之外全部暗淡模糊且不可点击，凸显日历范围 */}
        {swapPickTarget && longPressDate && (
          <div className="pointer-events-auto fixed inset-0 z-50 bg-black/40 dark:bg-black/55 backdrop-blur-[3px]" />
        )}

        {/* 年月作为完整标题同行展示，与右侧操作垂直居中。 */}
        <div className={`duty-month-toolbar ${swapPickTarget ? 'relative z-[60] mt-20' : ''}`}>
          <h2 className="duty-month-title" aria-live="polite" aria-atomic="true">
            {viewYear} 年 {viewMonth + 1} 月
          </h2>
          <div className="duty-month-actions">
            <button type="button" onClick={goToday} className="duty-month-today" title={`回到今天：${todayStr}`} aria-label={`回到今天，${todayStr}`}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="3" /><path d="M7 3v4m10-4v4M3 11h18" /><circle cx="12" cy="16" r="1.5" fill="currentColor" stroke="none" /></svg>
              回到今天
            </button>
            <div className="duty-month-paging" role="group" aria-label={showFullMonth ? '切换月份' : '切换周'}>
              <button type="button" onClick={() => pageCalendar(-1)} className="duty-month-arrow" title={previousPeriod} aria-label={previousPeriod}>
                <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
              </button>
              <button type="button" onClick={() => pageCalendar(1)} className="duty-month-arrow" title={nextPeriod} aria-label={nextPeriod}>
                <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" /></svg>
              </button>
            </div>
          </div>
        </div>

        {!currentDuty && (
          <div className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-xl p-3 text-xs text-yellow-700 dark:text-yellow-300 mb-2 text-center">
            请先导入值班表 · 支持 Excel (.xlsx/.xls) 格式
          </div>
        )}

        {/* 星期表头 */}
        <div className="duty-weekdays grid grid-cols-7 mb-1">
          {WEEKDAYS_CN.map((w, i) => (
            <div key={w} className={`text-center text-xs py-1 ${i === 0 || i === 6 ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400'}`}>
              {w}
            </div>
          ))}
        </div>

        {/* 日历网格 */}
        <div
          id="duty-calendar"
          ref={calendarGridRef}
          {...calendarSwipe.handlers}
          style={{ touchAction: 'pan-y pinch-zoom' }}
          className={`grid grid-cols-7 gap-1.5 ${swapPickTarget ? 'relative z-[60] mb-4' : ''}`}>
          {calendarCells.map((cell, i) => {
            if (!cell) return <div key={`empty-${i}`} className="h-12" />;
            return <DutyCalendarDay key={cell.date} cell={cell} index={i} todayStr={todayStr}
              selectedDate={selectedDate} groups={dateGroups.get(cell.date) ?? []} hasDuty={shiftsByDate.has(cell.date)}
              handlers={longPressHandlers} />;
          })}
        </div>
        {!swapPickTarget && (
          <div className="mb-1 mt-0.5 flex justify-center">
            <button type="button" onClick={toggleCalendar} className="duty-month-toggle"
              title={calendarExpanded ? '收起月历' : '展开整月'}
              aria-label={calendarExpanded ? '收起月历' : '展开整月'}
              aria-expanded={calendarExpanded} aria-controls="duty-calendar">
              <svg viewBox="0 0 8975 1024" aria-hidden="true">
                <path className="duty-month-toggle-wing" fill="currentColor" d="M6549.985882 0c404.178824 0 730.654118 128 977.197177 384 326.716235 363.881412 788.178824 536.455529 1387.64047 518.204235l1.807059 60.235294c-616.207059 18.733176-1094.957176-160.286118-1433.6-537.419294C7249.136941 182.091294 6938.503529 60.235294 6549.985882 60.235294H2366.644706c-388.517647 0-699.090824 121.856-933.827765 365.568-337.92 376.350118-816.609882 555.369412-1432.877176 536.636235l1.807059-60.235294c599.461647 18.251294 1060.924235-154.322824 1386.917647-517.421176C1636.050824 128 1962.465882 0 2366.704941 0h4183.220706z" />
                <path className="duty-month-toggle-arrow" fill="currentColor" d="M4451.388235 526.034824a54.633412 54.633412 0 0 1 73.125647 0l430.561883 387.373176a44.935529 44.935529 0 0 1 15.239529 33.370353c0 12.589176-5.541647 24.636235-15.239529 33.310118-20.239059 18.070588-52.043294 18.070588-72.282353 0l-394.420706-352.256-393.577412 352.256a55.296 55.296 0 0 1-73.065412 0 44.875294 44.875294 0 0 1-15.179294-33.310118c0-12.649412 5.481412-24.696471 15.179294-33.370353z" />
              </svg>
            </button>
          </div>
        )}

        {/* 选中日期详情 */}
        {selectedDate && (
          <div className="mt-2 mb-4">
            <div style={NO_BLUR} className="duty-detail-card">
              <div className="flex items-center justify-between mb-3">
                <div>
                  <span className="text-sm font-semibold text-gray-700 dark:text-gray-200">本周演练</span>
                  <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">
                    W{weekDrills.week} · {weekDrills.start} ~ {weekDrills.end}
                  </span>
                </div>
                <span className="text-xs text-gray-500 dark:text-gray-400">共 {weekDrills.items.length} 项</span>
              </div>
              {weekDrills.items.length === 0 ? (
                <div className="text-center py-4 text-sm text-gray-500 dark:text-gray-400">本周无演练安排</div>
              ) : (
                <div className="space-y-1.5">
                  {weekDrills.items.map((item, i) => (
                    <div
                      key={`${item.name}-${item.scene ?? ''}`}
                      style={NO_BLUR}
                      className="flex items-start gap-2 rounded-lg bg-blue-50 dark:bg-gray-700 px-2.5 py-2 text-sm text-gray-700 dark:text-gray-200"
                    >
                      <span className="shrink-0 mt-0.5 w-4 h-4 rounded-full bg-blue-500 text-white text-[10px] leading-4 text-center">
                        {i + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="leading-snug font-medium">{item.name}</div>
                        {item.scene && (
                          <div className="mt-0.5 text-xs leading-relaxed text-gray-500 dark:text-gray-400">{item.scene}</div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {selectedDate && (
          <div className="mt-2 mb-4">
            <div style={NO_BLUR} className="duty-detail-card">
              <div className="flex items-center justify-between mb-3">
                <div>
                  <span className="text-2xl font-bold text-gray-800 dark:text-white">{selectedDayOfMonth}</span>
                  <span className="ml-2 text-sm text-gray-500 dark:text-gray-400">{selectedDateObj ? `${selectedDateObj.getFullYear()}年${selectedDateObj.getMonth() + 1}月` : `${viewYear}年${viewMonth + 1}月`} · 周{selectedWeekday}</span>
                </div>
              </div>
              {selectedDayShifts.length === 0 && selectedSections.length === 0 ? (
                <div className="text-center py-6 text-sm text-gray-500 dark:text-gray-400">当天无排班</div>
              ) : (
                <div className="space-y-3">
                  {selectedSections.length === 0 ? (
                    <div className="text-center py-6 text-sm text-gray-500 dark:text-gray-400">当天无排班</div>
                  ) : selectedSections.map(sec => {
                      const g = sec.onDutyGroup;
                      const isNight = sec.shiftType === 'night';
                      const shiftLabel = isNight ? '夜班' : '白班';
                      // 该班组当天对应的演练条目，同类标签分组显示
                      const drills = groupDrillsByBadge(currentDuty?.drills?.filter(d => d.date === selectedDate && d.group === g) || []);
                      // 按日期、班组、白/夜班读取岗位表信息；同组白夜班各有一条时不会串用。
                      const role = findRole(selectedDate, g, sec.shiftType);
                      const persons = dutyPeople(sec, role, dutyRules);
                      // 名单按「日期 + 班组 + 白/夜班」缓存最近一次有效内容：
                      // 数据短暂为空时不卸载名单区，避免出现「无名单」空态。
                      const rosterKey = `${selectedDate}-${g}-${sec.shiftType}`;
                      if (persons.length > 0) rosterCacheRef.current.set(rosterKey, persons);
                      const roster = persons.length > 0 ? persons : rosterCacheRef.current.get(rosterKey) || [];
                      const openTags = roster.length > 0
                        ? () => setTagModal({
                            title: `${g ? `${g} 班组` : '长白班'} · ${shiftLabel}`,
                            subtitle: selectedDate,
                            date: selectedDate,
                            group: g,
                            category: sec.shiftType === 'night' ? 'night' : 'white',
                          })
                        : undefined;
                      return (
                        <div
                          key={`${g}-${sec.shiftType}`}
                          style={NO_BLUR}
                          className={`duty-detail-section duty-detail-section--${g || 'L'} p-3`}
                        >
                          <DutyHeading group={g} isNight={isNight} shiftLabel={shiftLabel} />
                          {drills.length > 0 && (
                            <div className="mb-2 space-y-1">
                              {drills.map((drill, i) => (
                                <DrillMarquee key={i} text={drill.name} badge={drill.badge} onClick={() => { openDrillModal(drills); }} />
                              ))}
                            </div>
                          )}
                          {roster.length > 0 && (
                            <div
                              className={`duty-people ${openTags ? 'duty-people--clickable' : ''}`}
                              onClick={openTags}
                              role={openTags ? 'button' : undefined}
                              tabIndex={openTags ? 0 : undefined}
                              aria-label={openTags ? `${g ? `${g} 班组` : '长白班'}${shiftLabel}人员标签，点击查看全部标签` : undefined}
                              onKeyDown={openTags ? (event) => {
                                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openTags(); }
                              } : undefined}
                            >
                              {roster.map(person => <DutyPersonChip key={person.name} person={person} rules={dutyRules} side={sec.shiftType} />)}
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 底部导航 */}
      <DutyNavigation />

      {/* 添加/导入弹窗 */}
      <Modal open={showAddModal} onClose={closeAddModal} className="w-full max-w-sm rounded-2xl shadow-2xl overflow-hidden max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between px-5 py-3 border-b border-gray-100 dark:border-gray-700">
              <h2 className="text-lg font-semibold dark:text-white">导入值班表</h2>
              <button onClick={closeAddModal} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-gray-400">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              <div>
                <label htmlFor="duty-file-input" className="block border-2 border-dashed border-blue-300 dark:border-blue-700 rounded-xl p-6 text-center cursor-pointer hover:border-blue-500 hover:bg-blue-50/50 dark:hover:bg-blue-900/20 transition-colors">
                  <input
                    id="duty-file-input"
                    ref={importFileRef}
                    type="file"
                    accept=".xlsx,.xls,.json"
                    multiple={false}
                    onChange={(e) => handleFileSelected(e.target.files)}
                    className="hidden" />
                  <div className="w-12 h-12 mx-auto bg-blue-100 dark:bg-blue-900/30 rounded-full flex items-center justify-center mb-2">
                    <svg className="w-6 h-6 text-blue-600 dark:text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" /></svg>
                  </div>
                  <p className="text-sm font-medium text-gray-700 dark:text-white">选择文件上传</p>
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">支持 Excel (.xlsx / .xls) / JSON (.json)</p>
                </label>
              </div>

              {importing && (
                <div className="text-center py-4 text-sm text-blue-600 dark:text-blue-400">
                  <svg className="w-5 h-5 animate-spin inline mr-2" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>
                  {importProgress || '解析中...'}
                </div>
              )}

              {importError && (
                <div className="p-3 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded-xl text-sm text-red-600 dark:text-red-400">
                  {importError}
                </div>
              )}

              {importPreview && (
                <div className="p-3 bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 rounded-xl space-y-2">
                  <div className="text-sm font-medium text-green-700 dark:text-green-300">✓ 解析成功</div>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div style={NO_BLUR} className="col-span-2 min-w-0 bg-white dark:bg-gray-800 rounded-lg p-2">
                      <div className="text-gray-500">值班表名</div>
                      <div className="font-medium text-gray-800 dark:text-white whitespace-normal break-words">{importPreview.schedule.name}</div>
                    </div>
                    <div style={NO_BLUR} className="col-span-2 min-w-0 bg-white dark:bg-gray-800 rounded-lg p-2">
                      <div className="text-gray-500">日期范围</div>
                      <div className="font-medium text-gray-800 dark:text-white whitespace-normal break-words leading-relaxed">{importPreview.preview.dateRange}</div>
                    </div>
                    <div style={NO_BLUR} className="bg-white dark:bg-gray-800 rounded-lg p-2">
                      <div className="text-gray-500">总人数</div>
                      <div className="font-medium text-gray-800 dark:text-white">{importPreview.preview.totalPeople} 人</div>
                    </div>
                    <div style={NO_BLUR} className="bg-white dark:bg-gray-800 rounded-lg p-2">
                      <div className="text-gray-500">总班次</div>
                      <div className="font-medium text-gray-800 dark:text-white">{importPreview.preview.totalShifts} 条</div>
                    </div>
                  </div>
                  {Object.keys(importPreview.preview.shiftDistribution).length > 0 && (
                    <div className="text-xs text-gray-500 mt-1">
                      班次分布：
                      {Object.entries(importPreview.preview.shiftDistribution).map(([t, n]) => (
                        <span key={t} className="ml-2">{SHIFT_LABEL[t as DutyShiftType] || t} {n}</span>
                      ))}
                    </div>
                  )}
                  {(importPreview.preview.totalDrills || importPreview.preview.totalWeekDrills) ? (
                    <div className="text-xs text-green-700 dark:text-green-400 mt-1">
                      {importPreview.preview.totalDrills ? `演练条目：${importPreview.preview.totalDrills} 条` : ''}
                      {importPreview.preview.totalDrills && importPreview.preview.totalWeekDrills ? ' · ' : ''}
                      {importPreview.preview.totalWeekDrills ? `周演练计划：${importPreview.preview.totalWeekDrills} 项` : ''}
                    </div>
                  ) : (
                    <div className="text-xs text-amber-700 dark:text-amber-500 mt-1">
                      未识别到演练条目：Excel 需含「序号 / 演练场景」或「周次 / 演练名称」表头，JSON 需提供 drills / weekDrills
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center gap-2 py-1">
                <div className="flex-1 h-px bg-gray-200 dark:bg-gray-700" />
                <span className="text-xs text-gray-500 dark:text-gray-400">或</span>
                <div className="flex-1 h-px bg-gray-200 dark:bg-gray-700" />
              </div>

              <button onClick={() => { closeAddModal(); openDownloadPanel(); }}
                className="w-full flex items-center gap-3 p-4 rounded-xl border border-gray-200 dark:border-gray-700 hover:border-purple-500 hover:bg-purple-50/50 dark:hover:bg-purple-900/20 transition-colors">
                <div className="w-10 h-10 bg-purple-100 dark:bg-purple-900/50 rounded-full flex items-center justify-center flex-shrink-0">
                  <svg className="w-5 h-5 text-purple-600 dark:text-purple-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>
                </div>
                <div className="text-left">
                  <div className="font-medium text-gray-800 dark:text-white text-sm">从数据来源下载</div>
                  <div className="text-xs text-gray-500 dark:text-gray-400">获取云端值班表资源</div>
                </div>
              </button>
            </div>

            {importPreview && (
              <div className="px-5 py-3 border-t border-gray-100 dark:border-gray-700">
                <button onClick={handleConfirmImport}
                  className="w-full py-2.5 bg-blue-500 text-white rounded-lg font-medium hover:bg-blue-600 transition-colors">
                  导入「{importPreview.schedule.name}」
                </button>
              </div>
            )}
      </Modal>

      {/* 推算未来排班 */}
      <Modal open={showForecastModal} onClose={closeForecastModal} className="rounded-2xl p-5 w-full max-w-sm shadow-2xl">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-lg font-semibold dark:text-white">推算未来排班</h3>
              <button onClick={closeForecastModal} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-gray-400">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
              根据当前值班表「{currentDuty?.name || ''}」的已有排班，排除调休、判断各班组基准轮转规律，自动往后循环推算。
            </p>
            <label className="block mb-4">
              <span className="text-sm text-gray-600 dark:text-gray-300 mb-1.5 block">推算截止日期</span>
              <input
                type="date"
                value={forecastEndDate}
                onChange={(e) => setForecastEndDate(e.target.value)}
                className="w-full px-3 py-2.5 rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-800 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
            </label>
            <div className="flex gap-2">
              <button onClick={closeForecastModal} className="flex-1 py-2.5 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg font-medium">取消</button>
              <button onClick={handleForecast} className="flex-1 py-2.5 bg-blue-500 text-white rounded-lg font-medium hover:bg-blue-600 transition-colors">开始推算</button>
            </div>
      </Modal>

      {/* 演练详情弹窗 */}
      <Modal open={drillModalItems !== null} onClose={closeDrillModal} zIndex={60} className="rounded-2xl p-5 w-full max-w-md shadow-2xl">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-lg font-semibold dark:text-white">演练详情</h3>
              <button onClick={closeDrillModal} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-gray-400">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="space-y-3 max-h-[65vh] overflow-y-auto">
              {(drillModalItems ?? []).map((drill, i) => (
                <div key={i} className="rounded-xl border border-gray-100 bg-gray-50/70 p-3 dark:border-gray-700 dark:bg-gray-800/60">
                  <div className="flex items-center gap-2 text-sm font-semibold text-gray-800 dark:text-gray-100">
                    {drill.badge && (
                      <span
                        className="duty-drill-badge"
                        style={{ color: drill.badge.color, borderColor: drill.badge.border, backgroundColor: drill.badge.background }}
                      >{drill.badge.text}</span>
                    )}
                    <span className="break-words">{drill.name}</span>
                  </div>
                  {drill.scene && (
                    <p className="mt-1.5 text-xs leading-relaxed text-gray-600 dark:text-gray-300 whitespace-pre-wrap break-words">{drill.scene}</p>
                  )}
                </div>
              ))}
            </div>
      </Modal>

      {/* 值班表切换抽屉（点击顶栏标题打开） */}
      <Modal open={showDutySheet} onClose={() => setShowDutySheet(false)} containerClassName="items-end" className="w-full max-w-lg rounded-2xl shadow-2xl overflow-hidden max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-gray-100 dark:border-gray-700">
              <div className="min-w-0">
                <h3 className="text-base font-semibold text-gray-800 dark:text-white">切换值班表</h3>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">共 {duties.length} 个值班表</p>
              </div>
              <button onClick={() => setShowDutySheet(false)} className="w-8 h-8 flex-shrink-0 flex items-center justify-center rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="flex-1 min-h-0 p-3 overflow-y-auto space-y-2">
              {duties.map(duty => {
                const active = duty.id === currentDutyId;
                const st = dutyListStats.get(duty.id);
                return (
                  <div key={duty.id}
                    className={`flex items-center gap-3 px-3 py-2.5 rounded-xl border transition-colors ${active ? 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800' : 'bg-white dark:bg-gray-800 border-gray-100 dark:border-gray-700 hover:border-gray-200 dark:hover:border-gray-600'}`}>
                    <button onClick={() => handleSelectDuty(duty.id)} style={NO_BLUR} className="flex-1 min-w-0 text-left">
                      <div className="flex items-center gap-1.5">
                        <span className={`truncate text-sm font-medium ${active ? 'text-blue-600 dark:text-blue-300' : 'text-gray-800 dark:text-gray-100'}`}>{duty.name}</span>
                        {active && <span className="flex-shrink-0 px-1.5 py-0.5 rounded-full text-[10px] leading-none bg-blue-500 text-white">当前</span>}
                      </div>
                      <div className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{st ? st.count : duty.shifts.length} 条班次 · {st ? st.people : 0} 人</div>
                    </button>
                    <button onClick={() => { setDutyToDelete(duty.id); setShowDeleteModal(true); }}
                      className="w-7 h-7 flex-shrink-0 flex items-center justify-center rounded-lg text-gray-500 dark:text-gray-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20" title="删除该值班表">
                      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                    </button>
                  </div>
                );
              })}
            </div>
      </Modal>

      {/* 删除确认 */}
      <Modal open={showDeleteModal} onClose={closeDeleteModal} className="rounded-2xl p-5 w-full max-w-sm shadow-2xl">
            <h3 className="text-lg font-semibold mb-2 dark:text-white">删除值班表</h3>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">确定删除？此操作不可撤销。</p>
            <div className="flex gap-2">
              <button onClick={closeDeleteModal} className="flex-1 py-2.5 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg font-medium">取消</button>
              <button onClick={handleDeleteConfirm} className="flex-1 py-2.5 bg-red-500 text-white rounded-lg font-medium">删除</button>
            </div>
      </Modal>

      {/* 长按操作面板（底部抽屉） */}
      <Modal open={showActionPanel} onClose={() => setShowActionPanel(false)} containerClassName="items-end" className="w-full max-w-lg rounded-2xl shadow-2xl overflow-hidden max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between px-5 py-3 border-b border-gray-100 dark:border-gray-700">
              <h3 className="text-lg font-semibold dark:text-white">操作 · {longPressDate}</h3>
              <button onClick={() => setShowActionPanel(false)} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-gray-400">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="p-5 space-y-3">
              <button onClick={() => { setEditBasis(currentDuty); setShowActionPanel(false); setDrillEditOpen(true); }}
                className="w-full flex items-center gap-3 p-4 rounded-xl border border-gray-200 dark:border-gray-700 hover:border-blue-400 hover:bg-blue-50/50 dark:hover:bg-blue-900/20 transition-colors">
                <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900/50 rounded-full flex items-center justify-center flex-shrink-0">
                  <svg className="w-5 h-5 text-blue-600 dark:text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
                </div>
                <div className="text-left">
                  <div className="font-medium text-gray-800 dark:text-white text-sm">内容改写</div>
                  <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">修改、新增当日卡片中的演练条目</div>
                </div>
              </button>
              <button onClick={() => { setEditBasis(currentDuty); setShowActionPanel(false); setSwapTargetDate(null); setSwapPickTarget(true); }}
                className="w-full flex items-center gap-3 p-4 rounded-xl border border-gray-200 dark:border-gray-700 hover:border-emerald-400 hover:bg-emerald-50/50 dark:hover:bg-emerald-900/20 transition-colors">
                <div className="w-10 h-10 bg-emerald-100 dark:bg-emerald-900/50 rounded-full flex items-center justify-center flex-shrink-0">
                  <svg className="w-5 h-5 text-emerald-700 dark:text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" /></svg>
                </div>
                <div className="text-left">
                  <div className="font-medium text-gray-800 dark:text-white text-sm">人员交换</div>
                  <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">与另一日期的人员对调（支持多选、数量可不等）</div>
                </div>
              </button>
              <button onClick={() => { setEditBasis(currentDuty); setShowActionPanel(false); setRoleEditOpen(true); }}
                className="w-full flex items-center gap-3 p-4 rounded-xl border border-gray-200 dark:border-gray-700 hover:border-purple-400 hover:bg-purple-50/50 dark:hover:bg-purple-900/20 transition-colors">
                <div className="w-10 h-10 bg-purple-100 dark:bg-purple-900/50 rounded-full flex items-center justify-center flex-shrink-0">
                  <svg className="w-5 h-5 text-purple-600 dark:text-purple-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" /></svg>
                </div>
                <div className="text-left">
                  <div className="font-medium text-gray-800 dark:text-white text-sm">岗位改写</div>
                  <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">编辑当日值班长与岗位分工</div>
                </div>
              </button>
            </div>
      </Modal>

      {/* 内容改写：演练条目编辑 */}
      <DrillEditModal
        open={drillEditOpen}
        date={longPressDate}
        initialRows={editDrills}
        defaultGroup={dateGroups.get(longPressDate || '')?.[0] || 'A'}
        onSave={(rows) => handleSaveDrills(longPressDate, rows)}
        onClose={() => setDrillEditOpen(false)}
      />

      {/* 岗位改写：岗位划分编辑 */}
      <RoleEditModal
        open={roleEditOpen}
        date={longPressDate}
        roles={editRoles}
        onSave={(roles, renames) => handleSaveRoles(longPressDate, roles, renames)}
        onClose={() => setRoleEditOpen(false)}
      />

      {/* 班组卡片：按姓名分组的全部人员标签 */}
      <DutyTagModal
        open={tagModal !== null}
        title={tagModal?.title || ''}
        subtitle={tagModal?.subtitle}
        persons={tagModalPersons}
        onMoveTag={handleMoveDutyTag}
        onRenameTag={handleRenameDutyTag}
        onAssignPatrol={handleAssignPatrol}
        approvalRequired={approvalRequired}
        patrolRulesReady={!!dutyRules}
        onClose={() => setTagModal(null)}
      />

      {/* 人员交换：跨日期对调向导 */}
      <SwapPersonnelModal
        open={swapOpen}
        date={longPressDate}
        targetDate={swapTargetDate}
        shifts={editBasis?.shifts || []}
        onApply={handleApplySwap}
        onClose={() => setSwapOpen(false)}
      />
    </div>
  );
};

export default DutySchedule;
