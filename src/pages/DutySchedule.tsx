import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useBackNavigation } from '../hooks/useBackNavigation';
import { useLocation, useNavigate } from 'react-router-dom';
import { useDutyScheduleStore } from '../store/dutyScheduleStore';
import { useDataSourceStore } from '../store/dataSourceStore';
import { DutyShift, DutyShiftType, DutyRoleAssignment, DutyDrill, DutySchedule as DutyScheduleData } from '../types';
import { useSafeArea } from '../hooks/useSafeArea';
import { useToast } from '../hooks/useToast';
import { useLongPress } from '../hooks/useLongPress';
import { useHorizontalSwipe } from '../hooks/useHorizontalSwipe';
import Modal from '../components/Modal';
import DrillEditModal from './duty/DrillEditModal';
import RoleEditModal from './duty/RoleEditModal';
import DutyTagModal, { DutyTagKind, DutyTagPerson, sortDutyTags } from './duty/DutyTagModal';
import { applyDutyRoleEdits, dutyLeaderLabel, dutyPostKind, normalizeRolePersonOrder, postLabel, roleShiftCategory, sortRolePosts, RoleNameChange } from '../utils/dutyRoleEdits';
import SwapPersonnelModal from './duty/SwapPersonnelModal';
import { fetchDutyIndex, checkDutyStatus } from '../utils/dutyScheduleIndex';
import { downloadPublishedDuty } from '../utils/publishedDuty';
import { mergePublishedDuty, sameDutyContent } from '../utils/dutyAutoUpdate';
import { assertSourceAvailable } from '../utils/dataSourceRequest';
import { parseDutyExcelFile, parseJsonDutyText, isRestShiftText, DutyParseResult } from '../utils/dutyParsers';
import { generateDutyForecast } from '../utils/dutyForecast';
import { dutyWithSharedAnnotations, preserveSharedAnnotations, sharedDutyReference } from '../utils/sharedDutyAnnotations';
import { applyDutyTagColors } from '../utils/dutyTagColors';

const STORAGE_KEY_CURRENT_DUTY = 'current-duty-id';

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

const formatDate = (d: Date): string => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

// ISO 周次：周一为一周起点，跨年按 ISO 规则归属年份
const isoWeekOf = (date: Date): number => {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
};

// 只在实际溢出时滚动；两份等宽内容按精确像素距离循环，宽屏不显示重复副本。
const DrillMarquee: React.FC<{ text: string; onClick: () => void }> = ({ text, onClick }) => {
  const ref = useRef<HTMLButtonElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [metrics, setMetrics] = useState({ overflow: false, distance: 0 });

  useEffect(() => {
    const viewport = ref.current;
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
  }, [text]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <button
      type="button"
      ref={ref}
      className="duty-drill"
      onClick={onClick}
      title={text}
      aria-label={text}
    >
      <span className={`duty-drill-track ${metrics.overflow ? 'duty-drill-track--scroll' : ''}`}
        style={{
          '--duty-scroll-distance': `${metrics.distance}px`,
          animationDuration: `${Math.max(8, metrics.distance / 28)}s`,
          animationPlayState: visible ? 'running' : 'paused',
        } as React.CSSProperties}>
        <span className="duty-drill-copy"><span ref={textRef}>{text}</span></span>
        {metrics.overflow && <span className="duty-drill-copy" aria-hidden="true">{text}</span>}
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
interface DutySection {
  shiftType: 'white' | 'night';
  onDutyGroup: string;      // 当班班组字母,如"D"
  groupShiftType: DutyShiftType;
  members: Array<{
    shift: DutyShift;
    origin: 'on' | 'cross' | 'rest'; // on=本班组正常上班, cross=跨班组来援, rest=本班组但当日休
  }>;
}

const DutySchedule: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const safeArea = useSafeArea();
  const { showSuccess, showError, showInfo } = useToast();
  const { duties, loadDuties, importDuty, importDutyWithSha, updateDuty, applyRemoteDuty, deleteDuty, resolveSharedDutyConflict } = useDutyScheduleStore();
  const isLoaded = useDutyScheduleStore((s) => s.isLoaded);
  // 修改审批入口只给登录的管理员看，未登录或普通成员保持默认的四个 tab。
  const isAdmin = useDataSourceStore((s) => s.account?.role === 'admin');

  // 直接以 localStorage 记忆的当前值班表 id 初始化（而非挂载后再异步 set），
  // 这样首帧就能命中数据，避免每次切回值班表 tab 先渲染一帧「空态」再跳变到完整布局的闪动
  const [currentDutyId, setCurrentDutyId] = useState<string | null>(() => localStorage.getItem(STORAGE_KEY_CURRENT_DUTY));
  const [editBasis, setEditBasis] = useState<DutyScheduleData>();
  const [showDutySheet, setShowDutySheet] = useState(false);

  const now = new Date();
  const [viewYear, setViewYear] = useState(() => now.getFullYear());
  const [viewMonth, setViewMonth] = useState(() => now.getMonth());
  const [selectedDate, setSelectedDate] = useState<string | null>(() => formatDate(now));

  const [showAddModal, setShowAddModal] = useState(false);

  const [showForecastModal, setShowForecastModal] = useState(false);
  const [forecastEndDate, setForecastEndDate] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-12-31`;
  });

  // 演练名称弹窗
  // drillModalText 只作开关（非空=打开）；drillModalDisplay 缓存当前文案，
  // 打开时同步写入、关闭时保留，这样退场动画期间文字不提前消失
  const [drillModalText, setDrillModalText] = useState<string | null>(null);
  const [drillModalDisplay, setDrillModalDisplay] = useState('');
  const openDrillModal = (text: string) => {
    setDrillModalDisplay(text);
    setDrillModalText(text);
  };
  const closeDrillModal = () => {
    setDrillModalText(null);
  };

  // 长按日历格 → 操作面板（内容改写 / 人员交换 / 岗位改写）
  const [longPressDate, setLongPressDate] = useState<string | null>(null);
  const [showActionPanel, setShowActionPanel] = useState(false);
  const [drillEditOpen, setDrillEditOpen] = useState(false);
  const [swapOpen, setSwapOpen] = useState(false);
  const [swapPickTarget, setSwapPickTarget] = useState(false);
  const [swapTargetDate, setSwapTargetDate] = useState<string | null>(null);
  const [roleEditOpen, setRoleEditOpen] = useState(false);
  // 班组卡片点击后按姓名分组展示的全部标签
  const [tagModal, setTagModal] = useState<{
    title: string; subtitle: string; persons: DutyTagPerson[];
    date: string; group: string; category: 'white' | 'night';
  } | null>(null);
  // 名单缓存：切换日期、自动同步或导入重算导致数据短暂为空时沿用上一次名单，
  // 避免班组卡片的名单区在数据就绪前被卸载，闪出「无名单」空态。
  const rosterCacheRef = useRef(new Map<string, DutyTagPerson[]>());

  const longPressHandlers = useLongPress({
    onLongPress: (e, target) => {
      calendarSwipe.cancel();
      const d = target?.dataset.date;
      if (d) {
        setSwapPickTarget(false);
        setSwapTargetDate(null);
        setSelectedDate(d);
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
        setSelectedDate(d);
      }
    },
  });

  // 内容改写：替换 longPressDate 当天的演练条目
  const handleSaveDrills = (date: string | null, rows: DutyDrill[]) => {
    if (!currentDuty || !date) return;
    const basis = editBasis ?? currentDuty;
    updateDuty(currentDuty.id, {
      drills: [...(basis.drills || []).filter((d) => d.date !== date), ...rows.map((r) => ({ ...r, date }))]
    }, basis);
    setDrillEditOpen(false);
    setLongPressDate(null);
    showSuccess(sharedReference ? '演练修改已保存，正在同步' : '演练内容已更新');
  };

  // 岗位改写：替换 longPressDate 当天的岗位划分
  const handleSaveRoles = (date: string | null, roles: DutyRoleAssignment[], renames: RoleNameChange[]) => {
    if (!currentDuty || !date) return;
    const basis = editBasis ?? currentDuty;
    updateDuty(currentDuty.id, {
      roles: applyDutyRoleEdits(basis.roles || [], date, roles, renames)
    }, basis);
    setRoleEditOpen(false);
    setLongPressDate(null);
    showSuccess(sharedReference ? '岗位修改已保存，正在同步' : '岗位划分已更新');
  };

  // 标签拖动：把某人当天的岗位标签移给同班组另一人，原持有人若当天没有岗位则显示为「当班」。
  // 只改当天这一条岗位记录，不做全表改名。
  const applyRolePatch = (
    date: string, group: string, category: 'white' | 'night',
    patch: (role: DutyRoleAssignment) => DutyRoleAssignment | null,
  ): boolean => {
    if (!currentDuty) return false;
    const basis = editBasis ?? currentDuty;
    const target = findRole(date, group, category);
    if (!target) return false;
    const next = patch(target);
    if (!next) return false;
    const roles = (basis.roles || []).map((role) => (
      role.date === target.date && role.group === target.group
        && roleShiftCategory(role.shiftType) === roleShiftCategory(target.shiftType)
        ? next
        : role
    ));
    updateDuty(currentDuty.id, { roles }, basis);
    return true;
  };

  const handleMoveDutyTag = (fromPerson: string, label: string, toPerson: string): boolean => {
    if (!tagModal) return false;
    const { date, group, category } = tagModal;
    return applyRolePatch(date, group, category, (role) => {
      const source = role.posts.find((post) => post.person.trim() === fromPerson && postLabel(post.name) === label);
      if (!source) return null;
      if (role.posts.some((post) => post.person.trim() === toPerson && postLabel(post.name) === label)) return null;
      const posts = role.posts.filter((post) => !(post.person.trim() === fromPerson && postLabel(post.name) === label));
      return { ...role, posts: sortRolePosts([...posts, { ...source, person: toPerson }]) };
    });
  };

  const handleRenameDutyTag = (person: string, label: string, nextLabel: string): boolean => {
    if (!tagModal) return false;
    const { date, group, category } = tagModal;
    const name = nextLabel.trim();
    if (!name) return false;
    return applyRolePatch(date, group, category, (role) => {
      const index = role.posts.findIndex((post) => post.person.trim() === person && postLabel(post.name) === label);
      if (index < 0) return null;
      const posts = role.posts.map((post, i) => (i === index
        ? { ...post, name, kind: dutyPostKind(name) }
        : post));
      return { ...role, posts: sortRolePosts(posts) };
    });
  };

  // 人员交换：整体替换班次列表（swapPersonnel 已在弹窗内完成对调）

  const handleApplySwap = (newShifts: DutyShift[]) => {
    if (!currentDuty) return;
    updateDuty(currentDuty.id, { shifts: newShifts }, editBasis ?? currentDuty);
    setSwapOpen(false);
    setLongPressDate(null);
    setSwapTargetDate(null);
    setSwapPickTarget(false);
    showSuccess(sharedReference ? '人员交换已保存，正在同步' : '人员交换成功');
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
  const currentDuty = useMemo(() => storedDuty && dutyWithSharedAnnotations(storedDuty), [storedDuty]);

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

  const findRole = (date: string, group: string, shiftType: 'white' | 'night') => {
    const role = rolesByDateGroup.exact.get(`${date}-${group}-${shiftType}`);
    if (role) return role;
    const legacy = rolesByDateGroup.byGroup.get(`${date}-${group}`) || [];
    return legacy.length === 1 ? legacy[0] : undefined;
  };

  // 日历格班组字母(date → 各类别当班班组,白前夜后),提前算好供渲染查表,
  // 避免每次渲染对 42 个格子重复做 Map 统计。
  // 规则(必须与详情"当班班组"一致):
  //   对每个班次类别(白/夜),人数最多的归属组 = 当班班组 = 显示字母;
  //   跨班组来援的人不改变该类别的当班班组归属。
  // ⚠️ 统计人数时必须剔除"休",否则非当班且休的班组(5人/组)会比实际当班(4人)的班组人数多,
  //    导致 Day 1 白班被 B(5个休) 胜 D(4人),选出错的当班班组!
  //    —— shiftsByDate 构建时已过滤休和非班组数据,此处无需再调 isRestShiftText。
  const dateGroups = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const [date, cellShifts] of shiftsByDate) {
      const catCount = new Map<string, Map<string, number>>(); // cat(white/night) -> group -> count
      for (const s of cellShifts) {
        const cat: 'white' | 'night' = s.shiftType === 'night' ? 'night' : 'white';
        if (!catCount.has(cat)) catCount.set(cat, new Map());
        const gm = catCount.get(cat)!;
        gm.set(s.group!, (gm.get(s.group!) || 0) + 1);
      }
      const groups: string[] = [];
      for (const catStr of ['white', 'night'] as const) { // 循环顺序即保证白在前、夜在后
        const gm = catCount.get(catStr);
        if (!gm || gm.size === 0) continue;
        let bestG = '';
        let bestN = 0;
        for (const [g, n] of gm.entries()) {
          if (n > bestN || (n === bestN && g < bestG)) { bestN = n; bestG = g; }
        }
        if (bestG) groups.push(bestG);
      }
      if (groups.length > 0) map.set(date, groups);
    }
    return map;
  }, [shiftsByDate]);

  const calendarCells = useMemo(() => {
    const firstDay = new Date(viewYear, viewMonth, 1);
    const startWeekday = firstDay.getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const cells: Array<{ date: string | null; day: number; isToday: boolean; inMonth: boolean }> = [];
    for (let i = 0; i < startWeekday; i++) cells.push({ date: null, day: 0, isToday: false, inMonth: false });
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = formatDate(new Date(viewYear, viewMonth, d));
      cells.push({ date: dateStr, day: d, isToday: dateStr === todayStr, inMonth: true });
    }
    // 只补齐最后一周,不再强制补满 6 行(避免月末出现整行空白)
    while (cells.length % 7 !== 0) {
      cells.push({ date: null, day: 0, isToday: false, inMonth: false });
    }
    return cells;
  }, [viewYear, viewMonth, todayStr]);

  // 选中日期所在自然周（ISO 周，周一→周日）的演练，供「本周演练」信息卡片展示。
  // 优先用年度计划表展开的周演练（每周通常 1-2 项，不标注班组）；
  // 没有年度计划时才回退到演练抽检明细，并按名称去重。
  const weekDrills = useMemo(() => {
    const base = selectedDate ? new Date(`${selectedDate}T00:00:00`) : new Date();
    const dayNum = base.getDay() || 7;
    const monday = new Date(base);
    monday.setDate(base.getDate() - dayNum + 1);
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);
    const start = formatDate(monday);
    const end = formatDate(sunday);
    const week = isoWeekOf(base);
    const plan = currentDuty?.weekDrills || [];
    const items: { name: string; scene?: string }[] = [];
    if (plan.length > 0) {
      for (const d of plan) {
        if (d.week !== week) continue;
        const name = d.name.trim();
        // 同名不同场景是不同演练，需要分别列出
        if (name && !items.some(i => i.name === name && (i.scene ?? '') === (d.scene ?? ''))) {
          items.push({ name, scene: d.scene });
        }
      }
    } else {
      const all = currentDuty?.drills || [];
      for (const d of all) {
        if (d.date < start || d.date > end) continue;
        const name = d.name.trim();
        if (name && !items.some(i => i.name === name)) items.push({ name });
      }
    }
    return { week, start, end, items };
  }, [currentDuty, selectedDate]);

  // 详情面板分组(白/夜 → 当班班组 → 成员 on/cross/rest),提取到 useMemo 避免每次渲染重算
  const selectedSections = useMemo<DutySection[]>(() => {
    const dayShifts = selectedDate ? allShiftsByDate.get(selectedDate) || [] : [];
    const sections: DutySection[] = [];

    // 遍历 shiftType:white first, then night
    for (const shiftTypeCat of ['white' as const, 'night' as const]) {
      // 该 shiftType 下,统计「实际当班」的每组人数(休的不计入 bucket,否则长白班会污染统计)
      const bucket = new Map<string, DutyShift[]>(); // group -> 该类别正常当班的人
      for (const s of dayShifts) {
        const g = s.group;
        if (!g) continue;
        const isNight = s.shiftType === 'night';
        const isRest = isRestShiftText(s.tasks[0]);
        if (isRest) continue; // 休/请假 → 不算当班人数
        const st = isNight ? 'night' : 'white';
        if (st !== shiftTypeCat) continue;
        if (!bucket.has(g)) bucket.set(g, []);
        bucket.get(g)!.push(s);
      }

      // 找主班组:当班人数最多的归属班组
      let onDutyGroup = '';
      let maxCount = 0;
      for (const [g, list] of bucket.entries()) {
        if (list.length > maxCount || (list.length === maxCount && g < onDutyGroup)) {
          maxCount = list.length;
          onDutyGroup = g;
        }
      }
      if (!onDutyGroup) continue;

      // 该当班班组的 groupShiftType:取 bucket 里第一个有班的 shiftType
      const first = bucket.get(onDutyGroup)?.[0];
      if (!first) continue;
      const groupShiftType: DutyShiftType = first.shiftType;

      // 成员收集:
      //   on    = 本班组正常当班(shiftTypeCat 匹配 & 非休)
      //   cross = 非本班组但 shiftTypeCat 匹配 & 非休(跨班组来援)
      //   rest  = 本班组但当日休/其它类型上班(标注灰删除线+休)
      // 注意:只把「当班班组休的人」放进该卡片;其他班组休的人不归入(否则会出现多余"援班")
      const added = new Set<string>();
      const members: DutySection['members'] = [];

      // 本班组正常当班人员优先，跨班组来援人员放在后面。
      for (const s of bucket.get(onDutyGroup) || []) {
        if (added.has(s.id)) continue;
        added.add(s.id);
        members.push({ shift: s, origin: 'on' });
      }
      // 再加跨班组来援的(shiftTypeCat 匹配且非休,但归属组 ≠ 当班班组)
      for (const [g, list] of bucket.entries()) {
        if (g === onDutyGroup) continue;
        for (const s of list) {
          if (added.has(s.id)) continue;
          added.add(s.id);
          members.push({ shift: s, origin: 'cross' });
        }
      }
      // 最后补:当班班组里,休/或其它 shiftType 当班的(标注休或其它)
      for (const s of dayShifts) {
        if (s.group !== onDutyGroup) continue;
        if (added.has(s.id)) continue;
        added.add(s.id);
        const isRest = isRestShiftText(s.tasks[0]);
        const isThisCat = (s.shiftType === 'night' ? 'night' : 'white') === shiftTypeCat;
        if (isRest || !isThisCat) {
          members.push({ shift: s, origin: 'rest' });
        } else {
          members.push({ shift: s, origin: 'on' });
        }
      }

      sections.push({ shiftType: shiftTypeCat, onDutyGroup, groupShiftType, members });
    }

    // 岗位划分（名单）独立于排班表：当天只有岗位划分、没有对应班次时也要生成班组卡片，
    // 否则名单会因班次缺失被整体卸载，页面显示成「无名单」。
    for (const role of fixedOrderRoles) {
      if (role.date !== selectedDate) continue;
      const category = roleShiftCategory(role.shiftType);
      if (sections.some(sec => sec.onDutyGroup === role.group && sec.shiftType === category)) continue;
      if (!role.group && !role.leader && role.posts.length === 0) continue;
      sections.push({
        shiftType: category,
        onDutyGroup: role.group,
        groupShiftType: role.shiftType,
        members: [],
      });
    }

    // 排序:白在前、夜在后;同类型按当班班组字母
    sections.sort((a, b) => {
      if (a.shiftType !== b.shiftType) return a.shiftType === 'white' ? -1 : 1;
      return a.onDutyGroup.localeCompare(b.onDutyGroup);
    });
    return sections;
  }, [selectedDate, allShiftsByDate, fixedOrderRoles]);

  const goPrevMonth = () => {
    if (viewMonth === 0) { setViewMonth(11); setViewYear(y => y - 1); }
    else setViewMonth(m => m - 1);
  };
  const goNextMonth = () => {
    if (viewMonth === 11) { setViewMonth(0); setViewYear(y => y + 1); }
    else setViewMonth(m => m + 1);
  };
  const goToday = () => {
    const now2 = new Date();
    setViewYear(now2.getFullYear());
    setViewMonth(now2.getMonth());
    setSelectedDate(formatDate(now2));
  };

  const calendarSwipe = useHorizontalSwipe({
    onSwipeLeft: goNextMonth,
    onSwipeRight: goPrevMonth,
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
      const index = await fetchDutyIndex();
      if (!index) { setRemoteError('无法获取值班表索引文件'); showError('获取值班表列表失败'); return; }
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
      if (localExist && (localExist.sourceSha !== duty.sha || localExist.locallyEdited)) {
        // 自动覆盖班次，但保留用户自己改过的演练/岗位标注
        const sharedAnnotations = preserveSharedAnnotations(localExist, duty.filename);
        const merged = mergePublishedDuty({ ...localExist, sharedAnnotations }, newDuty);
        applyRemoteDuty(localExist.id, {
          ...merged,
          ...(sharedAnnotations ? { sharedAnnotations } : {}),
          // 下载即与发布版本对齐，本地改动标记随之清零，面板不再显示「有更新」
          locallyEdited: false,
          sourceFilename: duty.filename,
          sourceType: duty.source
        }, duty.sha, {
          drills: newDuty.drills,
          roles: newDuty.roles
        });
        // 索引 sha 与实际内容可能不同步（Git SHA-1 / SHA-256），这里按实际展示内容判断，
        // 内容确实没变化时不要提示「更新成功」，以免用户以为界面没刷新
        if (sameDutyContent(localExist, merged)) showInfo(`「${newDuty.name}」已是最新，无需重复下载`);
        else showSuccess(`「${newDuty.name}」更新成功，本地标注已保留`);
      } else if (localExist) {
        // 已存在且无更新的记录：避免重复新建
        showInfo(`「${newDuty.name}」已是最新，无需重复下载`);
      } else {
        handleSelectDuty(importDutyWithSha(newDuty, duty.sha, duty.filename));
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
    deleteDuty(dutyToDelete);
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
        {sharedReference && storedDuty && (shared?.pending.length || shared?.error || shared?.conflict) ? (
          <div className="mb-2 border-b border-gray-200 py-2 text-xs text-gray-600 dark:border-gray-700 dark:text-gray-300">
            <div role="status">
              {shared.conflict ? '共享标注有冲突'
                : shared.pending.some((batch) => batch.submitted)
                  ? `已提交管理员审批（${shared.pending.filter((batch) => batch.submitted).reduce((total, batch) => total + Object.keys(batch.changes).length, 0)} 项修改），待通过`
                  : shared.pending.length > 0 && `${shared.pending.reduce((total, batch) => total + Object.keys(batch.changes).length, 0)} 项修改待同步`}
              {shared.error && <p>{shared.error}</p>}
            </div>
            {shared.conflict && (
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
            <div className="duty-month-paging" role="group" aria-label="切换月份">
              <button type="button" onClick={goPrevMonth} className="duty-month-arrow" title="上个月" aria-label="上个月">
                <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
              </button>
              <button type="button" onClick={goNextMonth} className="duty-month-arrow" title="下个月" aria-label="下个月">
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
          {...calendarSwipe.handlers}
          style={{ touchAction: 'pan-y pinch-zoom' }}
          className={`grid grid-cols-7 gap-1.5 mb-4 ${swapPickTarget ? 'relative z-[60]' : ''}`}>
          {calendarCells.map((cell, i) => {
            if (!cell.date) return <div key={i} className="h-12" />;
            const hasDuty = shiftsByDate.has(cell.date);
            // 班组字母直接查表(计算规则见上方 dateGroups 的注释,与详情"当班班组"一致)
            const groups = dateGroups.get(cell.date) || [];
            const isSelected = selectedDate === cell.date;
            const isWeekend = new Date(cell.date).getDay() === 0 || new Date(cell.date).getDay() === 6;
            const dayOfMonth = cell.day;
            // 状态类由 .duty-day 系列样式接管(见 index.css"日历日格"分节):
            // 不走全局 .bg-white / .rounded-* —— 那些会被沉浸式主题统一改写成半透明白卡片。
            const dayStateClass = [
              hasDuty ? 'duty-day--has' : '',
              cell.date < todayStr ? 'duty-day--past' : cell.date > todayStr ? 'duty-day--future' : '',
              cell.isToday ? 'duty-day--today' : '',
              isWeekend ? 'duty-day--weekend' : '',
              isSelected ? 'duty-day--selected' : ''
            ].filter(Boolean).join(' ');

            return (
              <button key={i}
                data-date={cell.date || ''}
                aria-current={cell.isToday ? 'date' : undefined}
                aria-pressed={isSelected}
                aria-label={`${cell.date}${cell.isToday ? '，今天' : ''}${groups.length ? `，班组 ${groups.join('、')}` : '，无排班'}`}
                {...longPressHandlers}
                style={NO_BLUR}
                className={`duty-day h-12 w-full touch-manipulation select-none ${dayStateClass}`}>
                <span className="duty-day-num">{cell.inMonth ? dayOfMonth : ''}</span>
                {cell.inMonth && hasDuty && (
                  <span className="duty-day-badges" style={{
                    gridTemplateColumns: `repeat(${Math.max(1, groups.length)}, minmax(0, 1fr))`,
                    // 一张背景横向分色，相邻班组交界处留一段渐变过渡，避免硬切造成的错位与色差突兀。
                    backgroundImage: groups.length ? `linear-gradient(to right, ${groups.map((g, index) => {
                      const color = `var(--band-${['A', 'B', 'C', 'D'].includes(g) ? g : 'other'})`;
                      const width = 100 / groups.length;
                      // 每个交界处取段宽的 18%，最多 4%，至少 1.5%，保证窄色块也能看出过渡。
                      const blend = Math.min(4, Math.max(1.5, width * 0.18));
                      const start = index * width + (index === 0 ? 0 : blend / 2);
                      const end = (index + 1) * width - (index === groups.length - 1 ? 0 : blend / 2);
                      return `${color} ${start}%, ${color} ${end}%`;
                    }).join(', ')})` : undefined,
                  }}>
                    {groups.map((g, index) => (
                      <span key={`${g}-${index}`} className="duty-day-badge" data-group={g}>
                        {g}
                      </span>
                    ))}
                  </span>
                )}
              </button>
            );
          })}
        </div>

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
                      // 该班组当天对应的演练名称
                      const drills = currentDuty?.drills?.filter(d => d.date === selectedDate && d.group === g) || [];
                      const drillNames = drills.map(d => d.name);
                      // 按日期、班组、白/夜班读取岗位表信息；同组白夜班各有一条时不会串用。
                      const role = findRole(selectedDate, g, sec.shiftType);
                      // 同一姓名只生成一个卡片标签，其余标签（岗位、休、跨组等）收进点击卡片后的弹窗。
                      const personMap = new Map<string, DutyTagPerson>();
                      const addTag = (rawName: string | undefined, label: string, kind: DutyTagKind) => {
                        const name = (rawName || '').trim();
                        if (!name) return;
                        const person = personMap.get(name);
                        if (person) {
                          if (!person.tags.some(tag => tag.label === label && tag.kind === kind)) person.tags.push({ label, kind });
                          return;
                        }
                        personMap.set(name, { name, tags: [{ label, kind }] });
                      };
                      if (role?.leader) addTag(role.leader, dutyLeaderLabel(role), 'leader');
                      for (const post of role?.posts || []) {
                        // 标签类型由岗位名决定：巡检区域 / 保洁 / 做表 / 休息。
                        // 白班不显示休息标签，但保留名单，只显示纯姓名。
                        // 未填写岗位名时同样保留名单，只显示姓名。
                        if (!postLabel(post.name)) { addTag(post.person, '当班', 'on'); continue; }
                        const kind = dutyPostKind(post.name);
                        if (!isNight && kind === 'rest') { addTag(post.person, '当班', 'on'); continue; }
                        addTag(post.person, postLabel(post.name), kind);
                      }
                      const sortedMembers = [...sec.members].sort((a, b) => Number((b.shift.originGroup || b.shift.group) === g) - Number((a.shift.originGroup || a.shift.group) === g));
                      for (const m of sortedMembers) {
                        const name = m.shift.personInCharge || '未命名';
                        const isRest = m.origin === 'rest' || isRestShiftText(m.shift.tasks[0]);
                        // 来源组:优先取人员交换后记录的 originGroup,无交换时取所在组
                        const originGroup = m.shift.originGroup || m.shift.group;
                        // 跨组支援:原 plan 里在别的班组当班(m.origin==='cross'),
                        // 或人员交换后来源组≠当前当班班组 → 标黄并标明原班组
                        const isCross = m.origin === 'cross' || (!!m.shift.originGroup && m.shift.originGroup !== g);
                        // 人员交换调入:弹窗里展示「由几号转到某班」完整信息
                        const swapped = !!m.shift.originGroup && m.shift.originGroup !== g && !isRest;
                        // 岗位表已给出休息标签时不再重复标注排班表里的「休」；白班不显示休息标签，只保留姓名
                        const hasRestTag = personMap.get(name)?.tags.some(tag => tag.kind === 'rest');
                        if (isRest && !hasRestTag) addTag(name, isNight ? '休息' : '当班', isNight ? 'rest' : 'on');
                        if (swapped) addTag(name, m.shift.originDate ? `由 ${m.shift.originDate} 转到 ${g} 班` : `由 ${originGroup} 转到 ${g} 班`, 'swap');
                        else if (isCross && originGroup) addTag(name, `${originGroup} 组来援`, 'cross');
                        if (!isRest && !swapped && !isCross) addTag(name, '当班', 'on');
                      }
                      const persons = [...personMap.values()];
                      // 名单按「日期 + 班组 + 白/夜班」缓存最近一次有效内容：
                      // 数据短暂为空时不卸载名单区，避免出现「无名单」空态。
                      const rosterKey = `${selectedDate}-${g}-${sec.shiftType}`;
                      if (persons.length > 0) rosterCacheRef.current.set(rosterKey, persons);
                      const roster = persons.length > 0 ? persons : rosterCacheRef.current.get(rosterKey) || [];
                      const openTags = roster.length > 0
                        ? () => setTagModal({
                            title: `${g ? `${g} 班组` : '长白班'} · ${shiftLabel}`,
                            subtitle: `${selectedDate} · 按姓名分组显示全部标签`,
                            persons: roster,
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
                          <div className="duty-section-heading">
                            <div className="flex items-center gap-2">
                            <span className={`duty-detail-badge duty-detail-badge--${g || 'L'}`}>
                              <span className="duty-detail-badge-letter">{g || '长'}</span>
                            </span>
                            <span className="duty-group-title">{g ? `${g} 班组` : '长白班'}</span>
                            </div>
                            <span className={`duty-shift-label ${isNight ? 'duty-shift-label--night' : 'duty-shift-label--day'}`}>
                              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                                {isNight ? <path d="M20.6 13.1A8.6 8.6 0 0 1 10.9 3.4 8.7 8.7 0 1 0 20.6 13.1Z" /> : <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5" /></>}
                              </svg>
                              {shiftLabel}
                            </span>
                          </div>
                          {drillNames.length > 0 && (
                            <div className="mb-2 space-y-1">
                              {drillNames.map((name, i) => (
                                <DrillMarquee key={i} text={name} onClick={() => { openDrillModal(drillNames.join('\n')); }} />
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
                              {roster.map((person) => {
                                // 姓名在前，标签一律排在人名之后；同类型标签位置固定：巡检 → 保洁 → 做表 → 休息 → 跨组/交换。
                                // 卡片只显示第一个标签，其余用 +N 收起，点击后弹窗查看全部。
                                const tags = sortDutyTags(person.tags.filter(tag => tag.kind !== 'on'));
                                const primary = tags[0] || person.tags[0];
                                const extra = Math.max(0, tags.length - 1);
                                const chipClass = primary.kind === 'leader' ? 'duty-person-chip--leader'
                                  : primary.kind === 'patrol' ? 'duty-person-chip--post'
                                  : primary.kind === 'cleaning' ? 'duty-person-chip--cleaning'
                                  : primary.kind === 'report' ? 'duty-person-chip--report'
                                  : primary.kind === 'rest' ? 'duty-person-chip--rest'
                                  : primary.kind === 'cross' || primary.kind === 'swap' ? 'duty-person-chip--cross'
                                  : '';
                                // 多标签时底色按 2:1:1 分段（首标签占一半），用颜色块暗示还有其他标签
                                const kinds = tags.map(tag => tag.kind).filter((kind, i, all) => all.indexOf(kind) === i).slice(0, 3);
                                const chipBg = (kind: string) => `var(--duty-tag-${kind}-bg, transparent)`;
                                const segmentStyle = kinds.length > 1
                                  ? { background: kinds.length === 2
                                      ? `linear-gradient(90deg, ${chipBg(kinds[0])} 0 66.7%, ${chipBg(kinds[1])} 66.7% 100%)`
                                      : `linear-gradient(90deg, ${chipBg(kinds[0])} 0 50%, ${chipBg(kinds[1])} 50% 75%, ${chipBg(kinds[2])} 75% 100%)` }
                                  : undefined;
                                return (
                                  <span key={person.name} style={{ ...NO_BLUR, ...segmentStyle }} className={`duty-person-chip ${chipClass}`}>
                                    <span className={primary.kind === 'rest' && isNight ? 'line-through' : ''}>{person.name}</span>
                                    {primary.kind !== 'on' && <span className="duty-person-role">{primary.label}</span>}
                                    {extra > 0 && <span className="duty-person-chip-extra">+{extra}</span>}
                                  </span>
                                );
                              })}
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
      <nav className="fixed bottom-0 left-0 right-0 bg-white border-t border-gray-200 shadow-lg dark:bg-gray-800 dark:border-gray-700" style={{ paddingBottom: safeArea.bottom }}>
        <div className="max-w-lg mx-auto flex justify-around py-0.5">
          <button onClick={() => navigate('/')} className="flex flex-col items-center py-1 px-4 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" /></svg>
            <span className="text-xs mt-0.5">首页</span>
          </button>
          <button className="flex flex-col items-center py-1 px-4 text-blue-600 dark:text-blue-400">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
            <span className="text-xs mt-0.5 font-medium">值班表</span>
          </button>
          {isAdmin && (
            <button onClick={() => navigate('/duty-approvals')} className="flex flex-col items-center py-1 px-4 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
              <span className="text-xs mt-0.5">审批</span>
            </button>
          )}
          <button onClick={() => navigate('/placeholder')} className="flex flex-col items-center py-1 px-4 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z" /></svg>
            <span className="text-xs mt-0.5">知识库</span>
          </button>
          <button onClick={() => navigate('/profile')} className="flex flex-col items-center py-1 px-4 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" /></svg>
            <span className="text-xs mt-0.5">我的</span>
          </button>
        </div>
      </nav>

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

      {/* 演练名称弹窗 */}
      <Modal open={drillModalText !== null} onClose={closeDrillModal} zIndex={60} className="rounded-2xl p-5 w-full max-w-sm shadow-2xl">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-lg font-semibold dark:text-white">演练名称</h3>
              <button onClick={closeDrillModal} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-gray-400">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="text-sm text-gray-700 dark:text-gray-200 whitespace-pre-wrap leading-relaxed break-words">
              {drillModalDisplay}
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
        persons={tagModal?.persons || []}
        onMoveTag={handleMoveDutyTag}
        onRenameTag={handleRenameDutyTag}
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
