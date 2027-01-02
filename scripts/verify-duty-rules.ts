import { calendarDays, dutySections, dutyPeople, weeklyPlan } from '../src/utils/dutyCalendar';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseJsonDutyText, parseDutyExcelFile } from '../src/utils/dutyParsers';
import { inferDutyRules, publishedPatrolRole, balancePatrol, recognitionSummary } from '../src/utils/dutyRuleInference';
import { assignDutyTag, aggregatePatrolTags, preferDutyRules, syncPatrolReferences, referencedLeaves, zoneRows, insertParentZone, validateDraft, normalizeDutyRules, emptyDutyRules, zoneIdForLabel } from '../src/utils/dutyRules';

const fixture = {
  roles: [
    { date: '2026-01-01', group: 'A', shiftType: 'morning', leader: '甲',
      posts: ['一层', '二层', '三层', '做表', ''].map(name => ({ name, person: '乙' })) },
    { date: '2026-01-02', group: 'A', shiftType: 'night', leader: '乙',
      posts: [{ name: '副岗位 一层', person: '甲' }] },
  ],
  drills: [{ date: '2026-01-01', group: 'A', name: '日演练' }],
  weekDrills: [{ week: 1, start: '2026-01-01', end: '2026-01-02', name: '周演练', scene: '场景' }],
};
const schedule = parseJsonDutyText('\uFEFF' + JSON.stringify(fixture), 'sample.json').schedule;
const draft = inferDutyRules(schedule);
const month = calendarDays(true, '2026-01-01', 2026, 0, '2026-01-01');
assert.equal(month.length, 35);
assert.equal(month[4]?.isToday, true);
assert.equal(month.filter(Boolean).length, 31);
const week = calendarDays(false, '2026-01-01', 2026, 0, '2026-01-01');
assert.equal(week.length, 7);
assert.equal(week[0]?.date, '2025-12-28');
assert.equal(weeklyPlan(schedule, '2026-01-01').items[0]?.name, '周演练');
const white = dutySections([], schedule.roles ?? [], '2026-01-01');
assert.equal(white[0].shiftType, 'white');
assert.equal(dutyPeople(white[0], schedule.roles?.[0], draft)[0].tags[0].kind, 'leader');
assert.equal(dutySections([], schedule.roles ?? [], '2026-01-02')[0].shiftType, 'night');
const night = dutySections([], schedule.roles ?? [], '2026-01-02')[0];
const rotationRole = { ...schedule.roles![1], posts: ['一层', '做表', '休息', '休息'].map(name => ({ name, person: '甲' })) };
const tagsFor = (section: typeof night) => dutyPeople(section, rotationRole, draft)
  .find(person => person.name === '甲')!.tags.map(tag => tag.kind);
assert.deepEqual(tagsFor(night), ['patrol', 'report', 'rest']);
assert.ok(!tagsFor(white[0]).includes('rest'));
assert.equal(dutySections([], schedule.roles ?? [], '2026-01-03').length, 0);
assert.deepEqual(draft.roster, [{ group: 'A', members: ['甲', '乙'] }]);
assert.equal(draft.zones.length, 3);
assert.equal(draft.shifts.white.length, 4);
assert.equal(draft.shifts.night[0].zoneId, draft.shifts.white[0].zoneId);
assert.equal(draft.drills.length, 2);
assert.equal(validateDraft(draft), undefined);
draft.zones[0].weight = 2;
const members = draft.roster[0].members;
assert.deepEqual(balancePatrol(draft, 'white', members, 0).map(r => r.weight), [2, 2]);
assert.equal(balancePatrol(draft, 'white', members, 1)[0].person, '乙');
// 巡检分配按楼层顺序连续分段：柴发 → 一层 → … → 屋面，同一层尽量不拆给多人。
const floorNames = ['柴发', '一层', '二层', '三层', '四层', '五层', '屋面'];
const floorRules = normalizeDutyRules({
  ...emptyDutyRules(),
  zones: [
    { id: 'd07', name: 'D07' },
    ...floorNames.map((name, i) => ({ id: 'f' + i, name, parentId: 'd07', weight: 1 })),
  ],
  shifts: { white: floorNames.map((name, i) => ({ id: 't' + i, name, kind: 'patrol', zoneId: 'f' + i })), night: [] },
});
const split = balancePatrol(floorRules, 'white', ['甲', '乙'], 0);
assert.deepEqual(split[0].tags, ['柴发', '一层', '二层']);
assert.deepEqual(split[1].tags, ['三层', '四层', '五层', '屋面']);
// 7 人分 5 层 + 柴发 + 屋面：权重尽量均衡，同层任务保持连续，每人最多涉及两个区域。
const patrolZones = [{ id: 'd07', name: 'D07' }];
for (const [id, name, weights] of [
  ['gen', '柴发', [4, 4]],
  ['f1', '一层', [4, 4, 4, 4, 4, 4, 1, 1]],
  ['f2', '二层', [4, 4, 4, 4, 4, 4, 1, 1]],
  ['f3', '三层', [4, 4, 4, 4, 4, 4, 1, 1]],
  ['f4', '四层', [4, 4, 4, 4, 4, 4, 1, 1]],
  ['f5', '五层', [4, 4, 4, 4, 4, 4, 1, 1]],
  ['roof', '屋面', [3, 3]],
] as const) {
  patrolZones.push({ id, name, parentId: 'd07' });
  weights.forEach((weight, i) => patrolZones.push({ id: `${id}-${i}`, name: `${name}-${i}`, parentId: id, weight }));
}
const patrolRules = normalizeDutyRules({
  ...emptyDutyRules(),
  zones: patrolZones,
  shifts: { white: [], night: [{ id: 'd07-tag', name: 'D07', kind: 'patrol', zoneId: 'd07' }] },
});
const patrolRows = balancePatrol(patrolRules, 'night', ['甲', '乙', '丙', '丁', '戊', '己', '庚'], 0);
const zoneFloor = (zoneId: string) => {
  let current = patrolZones.find(z => z.id === zoneId);
  while (current && current.parentId !== 'd07') current = patrolZones.find(z => z.id === current!.parentId);
  return current?.id;
};
const patrolTarget = patrolRules.zones
  .filter(z => z.id.includes('-'))
  .reduce((sum, z) => sum + (z.weight ?? 0), 0) / patrolRows.length;
for (const row of patrolRows) {
  const floors = new Set(row.zoneIds.map(zoneFloor));
  assert.ok(floors.size <= 2, `${row.person} 不应跨过多楼层: ${[...floors].join(',')}`);
  assert.ok(Math.abs(row.weight - patrolTarget) <= 2, `${row.person} 权重应尽量接近平均值`);
}
assert.deepEqual(patrolRows.map(row => row.weight).sort((a, b) => a - b), [20, 20, 20, 20, 21, 21, 22]);
draft.zones.forEach((z, i) => { z.parentId = i < 2 ? 'low' : 'all'; });
draft.zones.push({ id: 'low', name: '低层', parentId: 'all' }, { id: 'all', name: '全楼' });
const labels = (...names: string[]) => aggregatePatrolTags(names.map(label => ({ label, kind: 'patrol' })),
  draft.zones, name => draft.zones.find(z => z.name === name)?.id).map(t => t.label);
assert.deepEqual(labels('一层', '三层'), ['一层', '三层']);
assert.deepEqual(labels('一层', '二层'), ['低层']);
assert.deepEqual(labels('一层', '二层', '三层'), ['全楼']);
assert.deepEqual(labels('一层', '一层'), ['一层', '一层']);
// 旧岗位只有区域名称、没有 zoneId 时也能按名称解析后合并。
const nameOnly = (...names: string[]) => aggregatePatrolTags(
  names.map(label => ({ label, kind: 'patrol' })),
  draft.zones,
  name => zoneIdForLabel({ ...draft, shifts: { white: [], night: [] } }, 'white', name),
).map(t => t.label);
assert.deepEqual(nameOnly('一层', '二层'), ['低层']);
assert.deepEqual(nameOnly('一层', '二层', '三层'), ['全楼']);
assert.equal(validateDraft(draft), undefined);
const legacyTags = ['一层', '二层'].map(label => ({ label, kind: 'patrol', zoneId: 'old-' + label }));
const mergedLegacy = aggregatePatrolTags(legacyTags, draft.zones, name => zoneIdForLabel(draft, 'white', name));
assert.deepEqual(mergedLegacy.map(t => [t.label, t.zoneId]), [['低层', 'low']]);
assert.equal(zoneIdForLabel({ ...draft, zones: [{ id: 'id1', name: '(左)一层' }] }, 'white', '副岗位 （左） 一层'), 'id1');
const published = { published: true, updatedAt: 120, revision: 3, bound: true };
assert(!preferDutyRules({ ...published, published: false, updatedAt: 130 }, published));
assert(!preferDutyRules({ ...published, updatedAt: 110 }, published));
assert(preferDutyRules({ ...published, updatedAt: 140, revision: 2 }, published));
const unordered = [
  { id: 'floor', name: '一层', parentId: 'site' },
  { id: 'other', name: '二层', parentId: 'site' },
  { id: 'site', name: 'D07' },
  { id: 'left', name: '左', parentId: 'floor' },
  { id: 'right', name: '右', parentId: 'floor' },
];
assert.deepEqual(zoneRows(unordered).map(r => [r.zone.id, r.depth, r.childCount]),
  [['site', 0, 2], ['floor', 1, 2], ['left', 2, 0], ['right', 2, 0], ['other', 1, 0]]);
assert.equal(unordered[0].id, 'floor');
const referenced = normalizeDutyRules(draft);
referenced.shifts.white = [
  { id: 'building', name: '旧名称', kind: 'patrol', zoneId: 'all' },
  { id: 'part', name: '低层', kind: 'patrol', zoneId: 'low' },
  { id: 'none', name: '未关联', kind: 'patrol' },
];
referenced.rotation.posts.white = ['旧名称', '未关联', '做表'];
const linked = syncPatrolReferences(referenced);
assert.deepEqual(linked.rotation.posts.white, ['全楼', '做表']);
const unlinked = syncPatrolReferences({ ...linked, shifts: { ...linked.shifts, white: [] } }, linked);
assert.deepEqual(unlinked.rotation.posts.white, ['做表']);
assert.deepEqual(syncPatrolReferences(unlinked, linked).shifts.white, []);
assert.deepEqual(linked.shifts.white.map(t => t.name), ['全楼', '低层']);
assert.equal(referencedLeaves(linked, 'white').length, 3);
assert.equal(referencedLeaves(linked, 'night').length, 1);
linked.zones.push({id:'four', parentId:'all', name:'四层', weight:1.5});
assert.equal(zoneRows(linked.zones).find(row => row.zone.id === 'all')?.total, 5.5);
assert.equal(zoneRows(linked.zones).find(row => row.zone.id === 'low')?.total, 3);
const patrol = publishedPatrolRole(linked, 'A', 'white', '2026-01-01', ['乙']);
assert.equal(patrol?.posts.length, 4);
assert(patrol?.posts.every(post => post.person === '乙'));
// 值班长默认不参与自动巡检分配。
const withLeader = publishedPatrolRole(linked, 'A', 'white', '2026-01-01', ['甲', '乙'], schedule.roles![0]);
assert.ok(withLeader?.posts.every(post => post.person === '乙'));
// 班组名单中的值班长覆盖原岗位值班长；非巡检标签按名单顺序逐轮换人。
const namedRules = normalizeDutyRules({
  ...linked,
  roster: linked.roster.map(group => group.group === 'A' ? { ...group, leader: '甲' } : group),
  shifts: { ...linked.shifts, night: [...linked.shifts.night, { id: 'job', name: '做表', kind: 'report' }] },
  rotation: {
    ...linked.rotation,
    assignees: { white: { '做表': ['乙'] }, night: { '做表': ['甲', '乙'] } },
  },
});
assert.equal(validateDraft(namedRules), undefined);
const namedDay1 = publishedPatrolRole(namedRules, 'A', 'night', '2026-01-01', ['甲', '乙'], linked.shifts.night.length ? schedule.roles![1] : undefined);
assert.equal(namedDay1?.leader, '甲');
assert.equal(namedDay1?.posts.find(post => post.name === '做表')?.person, '甲');
assert.ok(namedDay1?.posts.filter(post => post.kind === 'patrol').every(post => post.person !== '甲'));
assert.equal(publishedPatrolRole(namedRules, 'A', 'night', '2026-01-02', ['甲', '乙'])?.posts.find(post => post.name === '做表')?.person, '乙');
assert.equal(balancePatrol(linked, 'white', ['甲'], 0)[0].weight, 5.5);
linked.shifts.night = [];
// 夜班没有配置巡检区域标签时保留原有岗位，不能把已有巡检标签清空。
assert.equal(publishedPatrolRole(linked, 'A', 'night', '2026-01-02', ['乙'], patrol)?.posts.length, 4);
const original = draft.zones[0];
const nested = insertParentZone(draft.zones, original.id, { id: 'middle', name: '中间层' });
assert.equal(nested[0].parentId, 'low');
assert.deepEqual(nested[1], { ...original, parentId: 'middle' });
assert.equal(original.parentId, 'low');
assert.equal(validateDraft({ ...draft, zones: nested }), undefined);
const top = insertParentZone(nested, 'all', { id: 'campus', name: '园区' });
assert.equal(top.find(z => z.id === 'all')?.parentId, 'campus');
assert.equal(top.find(z => z.id === 'campus')?.parentId, undefined);
assert.equal(validateDraft({ ...draft, zones: top }), undefined);
console.log('值班规则识别、权重、轮换与多层标签测试通过');

for (const path of process.argv.slice(2)) {
  const bytes = await readFile(path);
  const parsed = path.endsWith('.json') ? parseJsonDutyText(bytes.toString('utf8'), basename(path))
    : await parseDutyExcelFile(new File([bytes], basename(path)));
  const rules = inferDutyRules(parsed.schedule);
  assert.equal(validateDraft(rules), undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(normalizeDutyRules(rules))), JSON.parse(JSON.stringify(rules)));
  console.log(basename(path), recognitionSummary(rules));
}

const legacy = normalizeDutyRules(draft);
legacy.shifts.night.push({ id: 'job', name: '做表', kind: 'report' });
const library = syncPatrolReferences(legacy);
assert.equal(library.tagLibrary?.length, 1);
const job = library.tagLibrary![0];
const changed = syncPatrolReferences({ ...library, tagLibrary: [{ ...job, name: '日报' }] }, library);
for (const side of ['white', 'night'] as const) assert(changed.shifts[side].some(t => t.name === '日报'));
const detached = syncPatrolReferences({ ...changed, shifts: { ...changed.shifts, white: [] } }, changed);
assert.equal(detached.tagLibrary?.length, 1);
assert.equal(detached.shifts.night.length, changed.shifts.night.length);
const assigned = assignDutyTag(detached, 'white', 'tag:' + job.id);
assert.equal(assignDutyTag(assigned, 'white', 'tag:' + job.id), assigned);
assert.equal(assigned.shifts.white[0].name, '日报');
assert.equal(syncPatrolReferences({ ...assigned, tagLibrary: [] }, assigned).shifts.white.length, 0);
assert.equal(assignDutyTag(assigned, 'white', 'zone:' + draft.zones[0].id).shifts.white.length, 2);

// 跨年：底表已排到一月，岗位只排到十二月。历史旧组不能重新进入当前三组循环。
import { continueDutyRoles, generateDutyForecast } from '../src/utils/dutyForecast';
import { dutyWithSharedAnnotations } from '../src/utils/sharedDutyAnnotations';
import { whitePatrolRoles, displayedDutyRole, markRoleChanges } from '../src/utils/dutyRuleInference';
{
  const pairs = [['甲', '乙'], ['丙', '丁'], ['戊', '己'], ['旧甲', '旧乙']];
  const roles = [3, 2, 0, 1, 2].map((pair, i) => ({
    date: '2026-12-' + (13 + 4 * i), group: 'C', shiftType: 'morning' as const,
    posts: [
      ...pairs[pair].map((person, n) => ({ name: ['一层', '二层'][n], person })),
      ...pairs[(pair + 2) % 3].map(person => ({ name: '辅助巡检', person })),
    ],
  }));
  const shifts = Array.from({length: 8}, (_, i) => ({
    id: 'shift-' + i, date: '2027-01-' + String(2 + 4 * i).padStart(2, '0'),
    group: 'C', shiftType: 'morning' as const, tasks: ['白'], personInCharge: '甲',
  }));
  const generated = continueDutyRoles([...roles, { ...roles[0], group: 'D', date: '2027-01-31' }], shifts);
  assert.equal(generated.length, 8);
  generated.forEach((row, i) => {
    const { main, assist } = whitePatrolRoles(row);
    assert.deepEqual(main.sort(), [...pairs[i % 3]].sort());
    assert.deepEqual(assist.sort(), [...pairs[(i + 2) % 3]].sort());
  });
  assert.deepEqual(continueDutyRoles([...roles, ...generated], shifts), []);
  const manual = { ...generated[0], posts: [{ name: '一层', person: '替班' }] };
  const cached = dutyWithSharedAnnotations({ ...schedule, roles, shifts, sourceRoles: roles,
    sharedAnnotations: { snapshot: {revision: 1, entries: {
      'role/2027-01-02/C/white': {version: 'one', value: manual},
    }}, pending: [] },
  });
  assert.deepEqual(cached.roles?.find(r => r.date === manual.date), manual);
  assert.deepEqual(cached.roles?.find(r => r.date === shifts[1].date), generated[1]);
  const rules = { ...linked, roster: [{ group: 'C', members: [...pairs[1], ...pairs[0], ...pairs[2]] }],
    rotation: { ...linked.rotation, patrolGroups: ['C'] } };
  const day = generated[0].date;
  const old = publishedPatrolRole(rules, 'C', 'white', day, undefined, undefined, true)!;
  const saved = { ...old, posts: [...old.posts, { name: '做表', person: '丁' }] };
  const render = (row: typeof old) => displayedDutyRole(rules, 'C', 'white', day, undefined, row, cached)!;
  const fixed = render(saved);
  assert.deepEqual(whitePatrolRoles(fixed).main.sort(), [...pairs[0]].sort());
  assert.deepEqual(whitePatrolRoles(fixed).assist.sort(), [...pairs[2]].sort());
  assert.equal(fixed.posts.find(p => p.name === '做表')?.person, '丁');
  assert.deepEqual(render(manual), manual);
  const removed = markRoleChanges(fixed, { ...fixed, posts: fixed.posts.filter(p => p.name !== '一层') });
  assert.ok(!render(removed).posts.some(p => p.name === '一层'));
  const future = generateDutyForecast(shifts, '2027-02-03', roles);
  assert.deepEqual(whitePatrolRoles(future.roles.find(r => r.date === '2027-02-03')).main.sort(), [...pairs[2]].sort());
  console.log('跨年巡检、辅助巡检、缓存补齐、人工覆盖及继续推算测试通过');
}
