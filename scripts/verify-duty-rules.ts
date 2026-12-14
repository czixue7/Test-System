import { calendarDays, dutySections, dutyPeople, weeklyPlan } from '../src/utils/dutyCalendar';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseJsonDutyText, parseDutyExcelFile } from '../src/utils/dutyParsers';
import { inferDutyRules, publishedPatrolRole, balancePatrol, recognitionSummary } from '../src/utils/dutyRuleInference';
import { assignDutyTag, aggregatePatrolTags, syncPatrolReferences, referencedLeaves, zoneRows, insertParentZone, validateDraft, normalizeDutyRules } from '../src/utils/dutyRules';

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
draft.zones.forEach((z, i) => { z.parentId = i < 2 ? 'low' : 'all'; });
draft.zones.push({ id: 'low', name: '低层', parentId: 'all' }, { id: 'all', name: '全楼' });
const labels = (...names: string[]) => aggregatePatrolTags(names.map(label => ({ label, kind: 'patrol' })),
  draft.zones, name => draft.zones.find(z => z.name === name)?.id).map(t => t.label);
assert.deepEqual(labels('一层', '三层'), ['一层', '三层']);
assert.deepEqual(labels('一层', '二层'), ['低层']);
assert.deepEqual(labels('一层', '二层', '三层'), ['全楼']);
assert.deepEqual(labels('一层', '一层'), ['一层', '一层']);
assert.equal(validateDraft(draft), undefined);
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
const patrol = publishedPatrolRole(linked, 'A', 'white', '2026-01-01', ['甲']);
assert.equal(patrol?.posts.length, 4);
assert(patrol?.posts.every(post => post.person === '甲'));
assert.equal(balancePatrol(linked, 'white', ['甲'], 0)[0].weight, 5.5);
linked.shifts.night = [];
assert.equal(publishedPatrolRole(linked, 'A', 'night', '2026-01-02', ['乙'], patrol)?.posts.length, 0);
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
