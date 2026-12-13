import assert from 'node:assert/strict';
import { removeRoleLabel, createRoleDrafts, renameRoleDraft, finishRoleEdits, applyDutyRoleEdits, dutyLeaderLabel } from '../src/utils/dutyRoleEdits';
import type { DutyRoleAssignment } from '../src/types';
const roles: DutyRoleAssignment[] = [
  { date: '2026-10-21', group: 'C', shiftType: 'night', leader: '张三', posts: [{ name: '配电', person: '李四' }, { name: '暖通', person: '王五' }] },
  { date: '2026-10-21', group: 'A', shiftType: 'morning', leader: '赵六', posts: [{ name: '配电', person: '钱七' }] },
  { date: '2026-10-22', group: 'D', shiftType: 'night', leader: '孙八', posts: [{ name: '配电', person: '周九' }, { name: '暖通', person: '吴十' }] },
];
const untouched = structuredClone(roles);
let drafts = createRoleDrafts(roles.filter(role => role.date === '2026-10-21'));
drafts = renameRoleDraft(drafts, 0, null, '当班负责人');
drafts = renameRoleDraft(drafts, 0, 0, '供配电');
drafts[0].leader = '新值班长';
drafts[0].posts[0].person = '新成员';
const edits = finishRoleEdits(drafts);
const result = applyDutyRoleEdits(roles, '2026-10-21', edits.roles, edits.renames);
assert(result.every(role => dutyLeaderLabel(role) === '当班负责人'));
assert(result.every(role => role.posts.some(post => post.name === '供配电')));
assert.equal(result.find(role => role.date === '2026-10-22')!.leader, '孙八');
assert.equal(result.find(role => role.date === '2026-10-22')!.posts[0].person, '周九');
assert.equal(result.find(role => role.group === 'A')!.posts[0].person, '钱七');
assert.equal(result.find(role => role.group === 'C')!.posts[0].person, '新成员');
assert.deepEqual(roles, untouched, 'draft edits must not mutate source data');
assert(!JSON.stringify(result).includes('originalName'));
let swapped = renameRoleDraft(createRoleDrafts([roles[0]]), 0, 0, '暖通');
swapped = renameRoleDraft(swapped, 0, 1, '配电');
const swapEdits = finishRoleEdits(swapped);
const swappedTable = applyDutyRoleEdits(roles, roles[0].date, swapEdits.roles, swapEdits.renames);
assert.deepEqual(swappedTable.find(role => role.date === '2026-10-22')!.posts.map(post => post.name), ['暖通', '配电'], 'name swaps apply once without cascading');
assert.throws(() => finishRoleEdits(renameRoleDraft(createRoleDrafts([roles[0]]), 0, null, '  ')), /不能为空/);
// 岗位名可以留空：人员仍保留在名单中，且不产生跨日期的整表改名。
const cleared = createRoleDrafts([roles[0]]);
cleared[0].posts[0].name = '  ';
const clearedEdits = finishRoleEdits(cleared);
assert.deepEqual(clearedEdits.renames, [], '清空岗位名不应触发整表改名');
assert.equal(clearedEdits.roles[0].posts.length, 2, '清空岗位名后人员仍保留在名单中');
assert.equal(clearedEdits.roles[0].posts[0].person, '王五', '空岗位名的人员排在带名标签之后');
assert.equal(clearedEdits.roles[0].posts[1].person, '李四');
assert.equal(clearedEdits.roles[0].posts[1].name, '');
assert.equal(clearedEdits.roles[0].posts[1].kind, undefined);
const clearedTable = applyDutyRoleEdits(roles, roles[0].date, clearedEdits.roles, clearedEdits.renames);
assert.deepEqual(clearedTable.find(role => role.date === '2026-10-22')!.posts.map(post => post.name), ['配电', '暖通'], '其他日期不受清空影响');
console.log('✓ 岗位统一改名：全部日期/班组、值班长名称、姓名仅当天、交换名称不串改、草稿隔离与空名称校验');
console.log('✓ 空岗位名：人员保留在名单中、不触发整表改名、其他日期不受影响');

const [single] = createRoleDrafts([roles[0]]);
const kept = removeRoleLabel(single, 0);
assert.deepEqual(kept.posts[0], { name: '', person: '李四', originalName: '' });
assert.equal(finishRoleEdits([kept]).roles[0].posts.find(p => p.person === '李四')?.name, '');
assert.equal(finishRoleEdits([kept]).renames.length, 0);
const multi = { ...single, posts: [...single.posts, {name:'做表',person:'李四',originalName:'做表'}] };
assert.deepEqual(removeRoleLabel(multi, 0).posts.filter(p => p.person === '李四').map(p => p.name), ['做表']);
const duplicate = { ...single, posts: [...single.posts, {...single.posts[0],person:'其他成员'}] };
assert.equal(renameRoleDraft([duplicate],0,0,'')[0].posts[2].name,'配电');
console.log('✓ 移除最后一个标签保留姓名，清空同名标签不影响他人');
