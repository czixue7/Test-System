import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as XLSX from 'xlsx';

const saved = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (key: string) => saved.get(key) ?? null,
  setItem: (key: string, value: string) => saved.set(key, value),
  removeItem: (key: string) => saved.delete(key),
} });
(globalThis as any).window = new EventTarget();
const { useDataSourceStore: sources } = await import('../src/store/dataSourceStore');
const { useDutyScheduleStore: duties } = await import('../src/store/dutyScheduleStore');
const { downloadPublishedDuty } = await import('../src/utils/publishedDuty');
const { parseDutyExcelFile } = await import('../src/utils/dutyParsers');
const { fetchDutyIndex } = await import('../src/utils/dutyScheduleIndex');
const { syncDataNow } = await import('../src/utils/dataSync');
const { dutyWithSharedAnnotations } = await import('../src/utils/sharedDutyAnnotations');
const { contentHash } = await import('../src/utils/questionBankSync');

const workbook = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
  ['2026年10月排班表'], ['姓名', ...Array.from({ length: 31 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`)],
  ['C组-测试人员', ...Array.from({ length: 31 }, () => '夜')],
]), '2026年10月');
let binary = process.env.DUTY_EXCEL_FIXTURE
  ? new Uint8Array(await readFile(process.env.DUTY_EXCEL_FIXTURE))
  : new Uint8Array(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
let item = { name: '排班表', filename: 'duty/排班表.xlsx', downloadUrl: '/files/duty/排班表.xlsx', sha: await contentHash(binary) };
const base = 'https://controlled.test/prefix';
const token = 'controlled-test-token';
sources.getState().configure(base, token, 'unused-personal-space');
for (const entry of sources.getState().sources) if (entry.kind !== 'service') sources.getState().setSourceEnabled(entry.id, false);
duties.setState({ duties: [], isLoaded: true });
let requests: { url: string; init: RequestInit }[] = [];
globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
  const url = String(input);
  requests.push({ url, init });
  assert.equal(new Headers(init.headers).get('Authorization'), `Bearer ${token}`);
  assert.equal(init.method ?? 'GET', 'GET');
  assert(!init.body && !url.includes('/sync/') && !url.includes('unused-personal-space'));
  if (url.endsWith('/duty-index.json')) return Response.json({ systemDuties: [], userDuties: [item] });
  if (url.includes('/api/v1/duty-shared/sheet/')) return Response.json({ revision: 0, entries: {} });
  assert(url.startsWith(`${base}/files/duty/`));
  return new Response(new Uint8Array(binary));
}) as typeof fetch;

const local = (await parseDutyExcelFile(new File([new Uint8Array(binary)], '排班表.xlsx'))).schedule;
const normalize = (schedule: typeof local) => ({ name: schedule.name, description: schedule.description,
  shifts: schedule.shifts.map(({ id: _, ...shift }) => shift), drills: schedule.drills, roles: schedule.roles });
const index = await fetchDutyIndex();
assert(index && index.userDuties.length === 1);
const downloaded = await downloadPublishedDuty(index.userDuties[0]);
assert.deepEqual(normalize(downloaded), normalize(local), 'Published Excel must parse identically to local import');
assert(downloaded.shifts.length > 0);
if (!process.env.DUTY_EXCEL_FIXTURE) {
  const october = downloaded.shifts.filter(s => s.date.startsWith('2026-10-'));
  assert.equal(october.length, 31, 'ISO date headers must retain all original daily records');
  assert(october.every(s => s.shiftType === 'night' && s.personInCharge === '测试人员' && s.group === 'C'));
}
sources.getState().setSync('duty', true);
await syncDataNow('public');
assert.equal(duties.getState().duties.length, 1);
assert.deepEqual(normalize(duties.getState().duties[0]), normalize(local));
assert.equal(duties.getState().duties[0].shifts.length, local.shifts.length);
requests = [];
await syncDataNow('public');
assert.equal(requests.length, 1, 'Unchanged Excel must only read the catalog');
assert.equal(duties.getState().duties.length, 1);

const xlsx = binary;
binary = new Uint8Array(XLSX.write(XLSX.read(xlsx, { type: 'array' }), { type: 'buffer', bookType: 'biff8' }));
const legacy = await downloadPublishedDuty({ ...item, filename: 'duty/排班表.xls', downloadUrl: `${base}/files/duty/排班表.xls`, sha: await contentHash(binary) }, token);
assert.deepEqual(normalize(legacy), normalize(local), 'Legacy .xls and .xlsx must use the same import semantics');
binary = xlsx;
const original = duties.getState().duties[0];
const localDrill = { date: '2026-10-01', group: 'C', name: '本地演练' };
duties.getState().updateDuty(original.id, { name: '本机修改', drills: [localDrill] });
const updatedWorkbook = XLSX.read(binary, { type: 'array' });
XLSX.utils.book_append_sheet(updatedWorkbook, XLSX.utils.aoa_to_sheet([['辅助说明']]), '发布校验说明');
binary = new Uint8Array(XLSX.write(updatedWorkbook, { type: 'buffer', bookType: 'xlsx' }));
item = { ...item, sha: await contentHash(binary) };
await syncDataNow('public');
assert.equal(duties.getState().duties.length, 1, '值班表更新应覆盖原记录而不是新增副本');
const synced = duties.getState().duties[0];
assert.equal(synced.id, original.id);
assert.equal(synced.name, item.name);
assert.equal(synced.sourceSha, item.sha);
assert.deepEqual(dutyWithSharedAnnotations(synced).drills, [localDrill], '更新参考表必须保留待提交的共享标注');
assert.deepEqual(synced.drills, local.drills, '标注不得改写参考数据');
// JSON 与 Excel 共用解析：中文班次归一化，演练 / 岗位 / 名单完整保留，并按已有班次推算全年。
const data = { name: '新版值班表', shifts: [{ date: '2026-10-21', shiftType: '夜班', personInCharge: '测试人员', group: 'C' }],
  drills: [{ date: '2026-10-21', group: 'C', name: '测试演练' }],
  roles: [{ date: '2026-10-21', group: 'C', shiftType: '夜班', leader: '测试人员',
    posts: [{ name: '(左)柴发+一层', person: '巡检人员', kind: 'patrol' }] }] };
binary = new TextEncoder().encode(JSON.stringify(data));
item = { ...item, sha: await contentHash(binary) };
await assert.rejects(syncDataNow('public'), /识别|文件|Unsupported|格式/);
assert.equal(duties.getState().duties.length, 1, 'Malformed Excel must leave existing data untouched');
const jsonItem = { ...item, filename: 'duty/值班表.json', downloadUrl: `${base}/files/duty/值班表.json` };
const json = await downloadPublishedDuty(jsonItem, token);
assert.equal(json.shifts[0].shiftType, 'night');
assert.equal(json.shifts[0].personInCharge, '测试人员');
assert.deepEqual(json.drills, data.drills);
assert.equal(json.roles?.[0]?.leader, '测试人员');
assert.deepEqual(json.roles?.[0]?.posts, data.roles[0].posts);
assert(json.shifts.length > 300, 'JSON 导入与 Excel 一致：按已有班次推算全年班次');
await assert.rejects(downloadPublishedDuty({ ...jsonItem, sha: '0'.repeat(64) }, token), /完整性校验失败/);
assert(duties.getState().duties.some(d => d.id === original.id && dutyWithSharedAnnotations(d).drills?.some(drill => drill.name === localDrill.name)));

// An unbound import, including one created before source baselines, must update in place.
const { autoUpdateDuties, bindUnlinkedDuties } = await import('../src/utils/dutyAutoUpdate');
const { useToastStore } = await import('../src/components/Toast');
const updatedRoles = [{ date: '2026-11-28', group: 'C', shiftType: 'night', posts: [
  { name: '(整层)四层', person: '赵锐', kind: 'patrol' },
] }] as const;
const staleRoles = [{ date: '2026-11-28', group: 'C', shiftType: 'night', posts: [
  { name: '(左)屋面+四层', person: '旧人员', kind: 'patrol' },
] }] as const;
binary = new TextEncoder().encode(JSON.stringify({ ...data, name: item.name, roles: updatedRoles }));
item = { ...jsonItem, name: item.name, sha: await contentHash(binary) };
const stale = { ...original, name: item.name, sourceSha: undefined, sourceType: undefined,
  sourceFilename: undefined, sourceRoles: undefined, locallyEdited: true, sharedAnnotations: undefined,
  roles: structuredClone(staleRoles) as typeof original.roles };
duties.setState({ duties: [stale] });
assert.deepEqual(await autoUpdateDuties(), { updated: 1, failed: 0 });
const current = duties.getState().duties[0];
assert.equal(current.id, stale.id);
const currentRoles = current.roles || [];
assert(currentRoles.some(role => role.date === '2026-11-28' && role.posts.some(post => post.person === '赵锐')));
assert(!currentRoles.some(role => role.posts.some(post => post.person === '旧人员')), '旧岗位不得残留');
assert.equal(current.sourceSha, item.sha);
assert.deepEqual(current.sharedAnnotations?.pending, [], '旧表的岗位差异不应进入审批队列');

// Recover an update that recorded its SHA while leaving old roles on screen.
duties.setState({ duties: [{ ...current, roles: stale.roles }] });
requests = [];
assert.deepEqual(await autoUpdateDuties(), { updated: 0, failed: 0 });
assert(requests.every(request => request.url.endsWith('/duty-index.json')), 'Recovery must reuse the saved baseline without downloading again');
assert(!(duties.getState().duties[0].roles || []).some(role => role.posts.some(post => post.person === '旧人员')), 'Recovery must replace stale roles');
const toastCount = useToastStore.getState().toasts.length;
binary = new TextEncoder().encode(JSON.stringify({ ...data, name: item.name, description: '元数据更新', roles: updatedRoles }));
item = { ...item, sha: await contentHash(binary) };
assert.deepEqual(await autoUpdateDuties(), { updated: 0, failed: 0 });
assert.equal(useToastStore.getState().toasts.length, toastCount, 'No success toast for metadata-only changes');

// Production startup uses bindUnlinkedDuties before polling for updates.
duties.setState({ duties: [stale] });
assert.equal(await bindUnlinkedDuties(), 1);
const bound = duties.getState().duties[0];
assert.equal(bound.shifts[0].personInCharge, data.shifts[0].personInCharge);
assert.equal(bound.shifts[0].date, data.shifts[0].date, '绑定时须直接保存新底表班次');
assert.deepEqual(bound.sharedAnnotations?.pending, []);
assert(!JSON.stringify(dutyWithSharedAnnotations(bound)).includes('旧人员'));

const baselineRoles = structuredClone(staleRoles) as typeof original.roles;
const legacyEdit = { date: '2026-12-08', group: 'C', name: '旧版本保存过的演练' };
duties.setState({ duties: [{ ...stale, sourceRoles: baselineRoles,
  sourceDrills: stale.drills ?? [], drills: [...(stale.drills ?? []), legacyEdit] }] });
assert.equal(await bindUnlinkedDuties(), 1);
assert.deepEqual(duties.getState().duties[0].sharedAnnotations?.pending.flatMap(batch => Object.keys(batch.changes)),
  ['drill/2026-12-08/C'], '只迁移可由原始本地底表确认的旧编辑');

// A local edit is recorded when the user saves it, before the published file is known.
duties.setState({ duties: [stale] });
const draft = { date: '2026-12-09', group: 'C', name: '用户保存的演练' };
const undone = { ...draft, date: '2026-12-10', name: '已撤销的演练' };
duties.getState().updateDuty(stale.id, { drills: [...(stale.drills ?? []), draft, undone] });
duties.getState().updateDuty(stale.id, { drills: [...(stale.drills ?? []), draft] });
assert.equal(await bindUnlinkedDuties(), 1);
const edited = duties.getState().duties[0];
const pending = edited.sharedAnnotations?.pending;
assert.deepEqual(pending?.flatMap(batch => Object.keys(batch.changes)), ['drill/2026-12-09/C']);
assert.equal(edited.localDutyEdits, undefined);
assert(dutyWithSharedAnnotations(edited).drills?.some(row => row.name === draft.name));
assert(edited.drills?.some(row => row.name === data.drills[0].name), '底表只保存发布数据');

// Publishing a changed JSON updates the reference without adding an approval.
const next = { ...data, name: item.name,
  shifts: [{ ...data.shifts[0], personInCharge: '发布方更新的班次' }],
  roles: updatedRoles.map(role => ({ ...role, posts: [{ ...role.posts[0], person: '发布方更新的岗位' }] })) };
binary = new TextEncoder().encode(JSON.stringify(next));
item = { ...item, sha: await contentHash(binary) };
assert.deepEqual(await autoUpdateDuties(), { updated: 1, failed: 0 });
const refreshed = duties.getState().duties[0];
assert.deepEqual(refreshed.sharedAnnotations?.pending, pending, '发布更新不创建标注');
const overlay = dutyWithSharedAnnotations(refreshed);
assert.equal(overlay.shifts[0].personInCharge, '发布方更新的班次');
assert(overlay.roles?.some(row => row.posts.some(post => post.person === '发布方更新的岗位')));
assert(overlay.drills?.some(row => row.name === draft.name));
console.log('✓ 旧本地底表不会误入审批；仅保存过且未撤销的标注进入队列；发布更新先替换底表再叠加标注');
console.log(`✓ Published Excel: ${local.shifts.length} shifts, ${local.drills?.length ?? 0} drills, ${local.roles?.length ?? 0} roles; local/remote parsing, authenticated GET, no sync storage, unchanged reuse and invalid-file protection`);
