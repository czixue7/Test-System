import type { DutyRules, DutyShift, DutyShiftType, DutyRoleAssignment, DutySchedule } from '../types';
import { dutyLeaderLabel, dutyPostKind, postLabel, roleShiftCategory } from './dutyRoleEdits';
import type { DutyTagPerson, DutyTagKind } from './dutyTags';
import { isRestShiftText } from './dutyParsers/shared';

export const formatDate = (d: Date): string => {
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
interface DutySection {
  shiftType: 'white' | 'night';
  onDutyGroup: string;      // 当班班组字母,如"D"
  groupShiftType: DutyShiftType;
  members: Array<{
    shift: DutyShift;
    origin: 'on' | 'cross' | 'rest'; // on=本班组正常上班, cross=跨班组来援, rest=本班组但当日休
  }>;
}

export function calendarGroups(shiftsByDate: Map<string, DutyShift[]>) {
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
}

export function calendarDays(showFullMonth: boolean, weekAnchor: string, viewYear: number, viewMonth: number, todayStr: string) {
  const toCell = (day: Date) => {
    const date = formatDate(day);
    return { date, day: day.getDate(), isToday: date === todayStr };
  };
  if (!showFullMonth) {
    const anchor = new Date(`${weekAnchor}T00:00:00`);
    const sunday = anchor.getDate() - anchor.getDay();
    return Array.from({ length: 7 }, (_, index) =>
      toCell(new Date(anchor.getFullYear(), anchor.getMonth(), sunday + index)));
  }

  const firstDay = new Date(viewYear, viewMonth, 1);
  const startWeekday = firstDay.getDay();
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
  const cells: Array<ReturnType<typeof toCell> | null> = Array.from({ length: startWeekday }, () => null);
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push(toCell(new Date(viewYear, viewMonth, d)));
  }
  // 只补齐最后一周,不再强制补满 6 行(避免月末出现整行空白)
  while (cells.length % 7 !== 0) {
    cells.push(null);
  }
  return cells;
}

/** 同一天的演练按 badge.text 首次出现顺序分组，保证同类标签相邻显示。 */
export function groupDrillsByBadge<T extends { badge?: { text: string } }>(drills: T[]): T[] {
  const order: string[] = [];
  for (const drill of drills) {
    const key = drill.badge?.text ?? '';
    if (!order.includes(key)) order.push(key);
  }
  return order.flatMap(key => drills.filter(drill => (drill.badge?.text ?? '') === key));
}

export function weeklyPlan(currentDuty: Pick<DutySchedule, 'drills'> & { weekDrills?: DutyRules['drills'] } | undefined, selectedDate: string | null) {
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
}

export function dutySections(dayShifts: DutyShift[], fixedOrderRoles: DutyRoleAssignment[], selectedDate: string | null) {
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
    //   rest  = 本班组当日休息或在其他班次上班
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
}

export function dutyPeople(sec: DutySection, role?: DutyRoleAssignment, dutyRules?: DutyRules) {
  const g = sec.onDutyGroup;
  const isNight = sec.shiftType === 'night';
  // 同一姓名只生成一个卡片标签，其余标签（岗位、休、跨组等）收进点击卡片后的弹窗。
  const personMap = new Map<string, DutyTagPerson>();
  const addTag = (rawName: string | undefined, label: string, kind: DutyTagKind, zoneId?: string) => {
    const name = (rawName || '').trim();
    if (!name) return;
    const person = personMap.get(name);
    if (person) {
      if (!person.tags.some(tag => tag.label === label && tag.kind === kind && tag.zoneId === zoneId)) person.tags.push({ label, kind, zoneId });
      return;
    }
    personMap.set(name, { name, tags: [{ label, kind, zoneId }] });
  };
  if (role?.leader) addTag(role.leader, dutyLeaderLabel(role), 'leader');
  // 夜班的轮休与巡检、做表可以同时存在。只去重完全相同的标签。
  const configured = dutyRules?.shifts[sec.shiftType];
  const kindFor = (name: string) => configured?.find(tag => tag.name === postLabel(name))?.kind ?? dutyPostKind(name);
  for (const post of role?.posts || []) {
    // 先匹配当前班次的规则，未配置的岗位沿用名称识别。
    // 白班不显示休息标签，但保留名单，只显示纯姓名。
    // 未填写岗位名时同样保留名单，只显示姓名。
    if (!postLabel(post.name)) { addTag(post.person, '当班', 'on'); continue; }
    const kind = kindFor(post.name);
    if (!isNight && kind === 'rest') { addTag(post.person, '当班', 'on'); continue; }
    addTag(post.person, postLabel(post.name), post.zoneId ? "patrol" : kind, post.zoneId);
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
  return [...personMap.values()];
}
