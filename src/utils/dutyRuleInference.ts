import type { DutySchedule, DutyRules, DutyRoleAssignment } from '../types';
import { referencedLeaves, emptyDutyRules, newDutyRuleId } from './dutyRules';
import { dutyPostKind, postLabel, roleShiftCategory } from './dutyRoleEdits';

type Schedule = Pick<DutySchedule, 'shifts' | 'roles' | 'drills' | 'weekDrills'>;

export function inferDutyRules(schedule: Schedule): DutyRules {
  const rules = emptyDutyRules();
  const groups = new Map<string, Set<string>>();
  const addPerson = (group = '', person = '') => {
    if (!person.trim()) return;
    const key = group.trim();
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key)!.add(person.trim());
  };
  const firstDay = new Map<string, string>();
  for (const shift of schedule.shifts) {
    const group = (shift.originGroup ?? shift.group ?? '').trim();
    addPerson(group, shift.personInCharge);
    if (group && shift.shiftType === 'morning' && shift.date < (firstDay.get(group) ?? '9999-12-31')) {
      firstDay.set(group, shift.date);
    }
  }
  const rotation = rules.rotation;
  const roles = [...(schedule.roles ?? [])].sort((a, b) => a.date.localeCompare(b.date));
  for (const role of roles) {
    const side = roleShiftCategory(role.shiftType);
    const leader = role.leader?.trim();
    if (leader && !rotation.leaders[side].includes(leader)) rotation.leaders[side].push(leader);
    addPerson(role.group, leader);
    if (role.group && side === 'white' && !firstDay.has(role.group)) firstDay.set(role.group, role.date);
    for (const post of role.posts) {
      addPerson(role.group, post.person);
      const name = postLabel(post.name);
      if (!name || rotation.posts[side].includes(name)) continue;
      const kind = post.kind ?? dutyPostKind(name);
      let zoneId: string | undefined;
      if (kind === 'patrol') {
        let zone = rules.zones.find(z => z.name === name);
        if (!zone) {
          zone = { id: newDutyRuleId(), name, weight: 1 };
          rules.zones.push(zone);
        }
        zoneId = zone.id;
      }
      rules.shifts[side].push({ id: newDutyRuleId(), name, kind, zoneId });
      rotation.posts[side].push(name);
    }
  }
  rules.roster = Array.from(groups, ([group, members]) => ({ group, members: [...members] }));
  rotation.groupOrder = [...firstDay.keys()].sort((a, b) => firstDay.get(a)!.localeCompare(firstDay.get(b)!));
  rotation.anchorDate = firstDay.get(rotation.groupOrder[0]) ?? roles[0]?.date ?? schedule.shifts[0]?.date ?? '';
  for (const { name, week, scene, major } of schedule.weekDrills ?? []) {
    rules.drills.push({ name, week, scene, major });
  }
  for (const name of new Set(schedule.drills?.map(d => d.name.trim()))) {
    if (name) rules.drills.push({ name });
  }
  return rules;
}

export function recognitionSummary(rules: DutyRules) {
  return '识别草稿 · 白班 ' + rules.shifts.white.length + ' 项，夜班 ' + rules.shifts.night.length
    + ' 项，巡检区域 ' + rules.zones.length + ' 个，演练 ' + rules.drills.length + ' 项，名单 '
    + rules.roster.length + ' 组。循环按首次出现顺序推测，权重默认 1，请核对后保存。';
}

// 先分配重任务，再补给当前负荷最低的人。同等负荷按名单轮换。
export function balancePatrol(rules: DutyRules, side: 'white' | 'night', members: string[], round: number) {
  const people = [...new Set(members.map(m => m.trim()).filter(Boolean))];
  const rows = people.map((_, i) => ({
    person: people[(i + round) % people.length], weight: 0, tags: [] as string[], zoneIds: [] as string[],
  }));
  if (!rows.length) return rows;
  const tasks = referencedLeaves(rules, side).map(zone => ({
    id: zone.id, name: zone.name, weight: zone.weight ?? 1,
  })).sort((a, b) => b.weight - a.weight);
  for (const task of tasks) {
    const row = rows.reduce((a, b) => b.weight < a.weight ||
      (a.weight === b.weight && b.tags.length < a.tags.length) ? b : a);
    row.tags.push(task.name);
    row.zoneIds.push(task.id);
    row.weight += task.weight;
  }
  return rows;
}

// 只替换自动巡检岗位。实际出勤优先，名单顺序用于解决同权重任务的分配顺序。
export function publishedPatrolRole(rules: DutyRules, group: string, side: 'white' | 'night', date: string,
  present: string[] | undefined, original?: DutyRoleAssignment): DutyRoleAssignment | undefined {
  const roster = rules.roster.find(item => item.group === group);
  if (!roster || (rules.rotation.anchorDate && date < rules.rotation.anchorDate)) return original;
  const members = present ? roster.members.filter(person => present.includes(person)) : roster.members;
  const active = present ? [...members, ...present.filter(person => !members.includes(person))] : members;
  if (!active.length) return original;
  const days = (Date.parse(date) - Date.parse(rules.rotation.anchorDate || date)) / 86400000;
  const round = Number.isFinite(days) ? Math.max(0, Math.floor(days / Math.max(1, rules.rotation.groupOrder.length))) : 0;
  const rows = balancePatrol(rules, side, active, round);
  const other = (original?.posts ?? []).filter(post => !post.name || (post.kind ?? dutyPostKind(post.name)) !== 'patrol');
  const posts = rows.flatMap(row => row.tags.map((name, i) => ({
    person: row.person, name, kind: 'patrol' as const, zoneId: row.zoneIds[i],
  })));
  return {
    ...original, date, group, shiftType: side === 'night' ? 'night' : 'morning',
    posts: [...other, ...posts],
  };
}
