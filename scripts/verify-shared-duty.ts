import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { DutyDrill, SharedDutyBatch, SharedDutySnapshot } from '../src/types';

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
} });
Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
Object.defineProperty(globalThis, 'document', { configurable: true, value: Object.assign(new EventTarget(), {
  visibilityState: 'visible',
}) });

const { useDataSourceStore } = await import('../src/store/dataSourceStore');
const { useDutyScheduleStore } = await import('../src/store/dutyScheduleStore');
const { dutyWithSharedAnnotations } = await import('../src/utils/sharedDutyAnnotations');
const { countPendingDutyApprovals } = await import('../src/utils/dutyApprovalComparison');
const { startSharedDutySync } = await import('../src/utils/sharedDutySync');
const base = 'https://service.test/prefix';
const token = 'shared-duty-test-token';
useDataSourceStore.getState().configure(base, token, 'unused-private-space');
// 提交共享标注需要登录账号，未登录时只提示不同步。
useDataSourceStore.getState().setAccount({ token, username: '测试账号', role: 'member' });
const filename = `service:${encodeURIComponent(base)}:duty/排班表.xlsx`;
const store = useDutyScheduleStore.getState();
const drill = (date: string, name: string): DutyDrill => ({ date, group: 'C', name });
const day = '2026-11-28';
const referenceDrill = drill(day, '参考表');
const referenceDrills = [referenceDrill, drill(day, '参考表第二项')];
const schedule = { name: '排班表', shifts: [], drills: referenceDrills, sourceType: 'user' as const };
const leftId = store.importDutyWithSha(schedule, 'a'.repeat(64), filename);
const rightId = store.importDutyWithSha(schedule, 'a'.repeat(64), filename);
const raw = (id: string) => store.getDuty(id)!;
const drillKey = `drill/${day}/C`;
assert.equal(countPendingDutyApprovals({
  ...raw(leftId),
  sharedAnnotations: {
    snapshot: { revision: 1, entries: { [drillKey]: { version: 'latest', value: referenceDrills } } },
    pending: [
      { id: 'old', submitted: 'old-receipt', changes: { [drillKey]: { expected: 'latest', value: referenceDrills } } },
      { id: 'valid', submitted: 'valid-receipt', changes: { [drillKey]: { expected: 'latest', value: [drill(day, '新演练')] } } },
    ],
  },
}), 1, '服务台仍保留的无效审批不计入待通过');
const displayed = (id: string) => dutyWithSharedAnnotations(raw(id));
const waitUntil = async (condition: () => boolean) => {
  const deadline = Date.now() + 8000;
  while (!condition()) {
    assert(Date.now() < deadline, '共享同步没有在测试期限内完成');
    await delay(10);
  }
};

let snapshot: SharedDutySnapshot = { revision: 0, entries: {} };
const waiters = new Set<(value: Response) => void>();
const accepted = new Set<string>();
let loseNextWriteResponse = false;
let failWatch = false;
let snapshotReads = 0;
const anonymousSubmitterIds: string[] = [];
let approvalChecks = 0;
let answerApprovalStatus: ((value: Response) => void) | undefined;
globalThis.fetch = (async (input, init) => {
  const url = new URL(String(input));
  assert.equal(url.origin + '/prefix', base);
  assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${token}`);
  assert(!url.pathname.includes('unused-private-space'));
  if (url.pathname.endsWith('/duty-approvals/status')) {
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('X-Account-Token'), null);
    const query = JSON.parse(String(init?.body));
    assert.equal(query.resourceId, 'duty');
    assert.equal(query.relative, '排班表.xlsx');
    assert(query.submissions.every((item: { id?: string; batchId?: string }) => item.id && item.batchId));
    approvalChecks++;
    return new Promise<Response>(resolve => { answerApprovalStatus = resolve; });
  }
  if (init?.method === 'PUT') {
    const batch = JSON.parse(String(init.body)) as SharedDutyBatch & { anonymousSubmitter?: string };
    if (batch.anonymousSubmitter) anonymousSubmitterIds.push(batch.anonymousSubmitter);
    if (accepted.has(batch.id)) return Response.json(snapshot);
    if (Object.entries(batch.changes).some(([key, change]) => (snapshot.entries[key]?.version ?? null) !== change.expected)) {
      return Response.json(snapshot, { status: 409 });
    }
    snapshot = { revision: snapshot.revision + 1, entries: { ...snapshot.entries } };
    for (const [key, change] of Object.entries(batch.changes)) snapshot.entries[key] = { version: batch.id, value: change.value };
    accepted.add(batch.id);
    for (const resolve of waiters) resolve(Response.json(snapshot));
    waiters.clear();
    if (loseNextWriteResponse) {
      loseNextWriteResponse = false;
      throw new Error('connection reset');
    }
    return Response.json(snapshot);
  }
  const requested = url.pathname.match(/\/watch\/(\d+)\//);
  if (requested && failWatch) throw new Error('connection reset');
  if (!requested) snapshotReads++;
  if (requested && Number(requested[1]) === snapshot.revision) {
    return new Promise<Response>(resolve => waiters.add(resolve));
  }
  return Response.json(snapshot);
}) as typeof fetch;

let stop = startSharedDutySync();
try {
  await waitUntil(() => waiters.size === 2);
  assert.deepEqual(displayed(leftId).drills, referenceDrills);
  store.setSharedDutyError(leftId, filename, '旧连接错误');
  store.setSharedDutyError(rightId, filename, '标注提交失败：请重新登录');
  for (const resolve of waiters) resolve(new Response(null, { status: 204 }));
  waiters.clear();
  await waitUntil(() => !raw(leftId).sharedAnnotations?.error && waiters.size === 2);
  assert.equal(raw(rightId).sharedAnnotations?.error, '标注提交失败：请重新登录');
  store.setSharedDutyError(rightId, filename, '');
  const staleEditor = displayed(rightId);
  store.updateDuty(leftId, { drills: [drill(day, '甲端修改')] });
  await waitUntil(() => displayed(rightId).drills?.[0]?.name === '甲端修改' && !raw(leftId).sharedAnnotations?.pending.length);

  store.updateDuty(rightId, { drills: [drill(day, '乙端旧编辑器修改')] }, staleEditor);
  await waitUntil(() => raw(rightId).sharedAnnotations?.conflict === true);
  assert.equal(displayed(leftId).drills?.[0]?.name, '甲端修改');
  store.resolveSharedDutyConflict(rightId, false);
  assert.equal(displayed(rightId).drills?.[0]?.name, '甲端修改');

  stop();
  for (const resolve of waiters) resolve(new Response(null, { status: 204 }));
  waiters.clear();
  store.updateDuty(rightId, { drills: [...(displayed(rightId).drills ?? []), drill('2026-11-29', '离线标注')] });
  assert.equal(raw(rightId).sharedAnnotations?.pending.length, 1);
  assert(storage.get('exam-store:duty-schedules')?.includes('离线标注'), '离线队列须持久化');
  loseNextWriteResponse = true;
  stop = startSharedDutySync();
  await waitUntil(() => displayed(leftId).drills?.some(item => item.name === '离线标注') === true);
  await waitUntil(() => raw(rightId).sharedAnnotations?.pending.length === 0);
  assert.equal(snapshot.revision, 2, '提交响应丢失时重试同一批次，不重复写入');
  store.updateDuty(leftId, { drills: (displayed(leftId).drills ?? []).filter(item => item.date !== day) });
  await waitUntil(() => displayed(rightId).drills?.every(item => item.date !== day) === true);
  assert.deepEqual(raw(leftId).drills, referenceDrills);
  assert.deepEqual(raw(rightId).drills, referenceDrills);
  await waitUntil(() => raw(leftId).sharedAnnotations?.pending.length === 0);

  stop();
  for (const resolve of waiters) resolve(new Response(null, { status: 204 }));
  waiters.clear();
  store.updateDuty(rightId, { drills: [drill(day, '服务恢复后重提')] });
  assert.equal(raw(rightId).sharedAnnotations?.pending.length, 1);
  assert.notEqual(raw(rightId).sharedAnnotations?.pending[0].changes[`drill/${day}/C`].expected, null);
  snapshot = { revision: 0, entries: {} };
  accepted.clear();
  stop = startSharedDutySync();
  await waitUntil(() => raw(rightId).sharedAnnotations?.pending.length === 0
    && displayed(leftId).drills?.some(item => item.name === '服务恢复后重提') === true);
  assert.equal(snapshot.revision, 1);
  assert.equal(raw(rightId).sourceSha, 'a'.repeat(64));

  stop();
  for (const resolve of waiters) resolve(new Response(null, { status: 204 }));
  waiters.clear();
  store.updateDuty(rightId, { drills: [drill(day, '本机离线修改')] });
  snapshot = { revision: 0, entries: {
    [`drill/${day}/C`]: { version: 'different', value: [drill(day, '服务端有不同的标注')] },
  } };
  accepted.clear();
  stop = startSharedDutySync();
  await waitUntil(() => raw(rightId).sharedAnnotations?.conflict === true);
  assert.equal(raw(rightId).sharedAnnotations?.pending.length, 1);
  assert.equal(displayed(leftId).drills?.[0]?.name, '服务端有不同的标注');
  await waitUntil(() => waiters.size === 2);
  const readsBeforeFallback = snapshotReads;
  failWatch = true;
  for (const resolve of waiters) resolve(new Response(null, { status: 204 }));
  waiters.clear();
  await waitUntil(() => snapshotReads >= readsBeforeFallback + 2);
  assert(!raw(leftId).sharedAnnotations?.error, '断开的长轮询应降级为短请求，不误报服务不可用');
  assert.equal(displayed(leftId).drills?.[0]?.name, '服务端有不同的标注');
  console.log('✓ 共享排班：同一来源版本回退可重提，保留离线标注和真实冲突');
} finally {
  stop();
  for (const resolve of waiters) resolve(new Response(null, { status: 204 }));
}

useDataSourceStore.getState().setAccount(null);
useDutyScheduleStore.setState({ duties: [] });
const anonymousId = store.importDutyWithSha(schedule, 'a'.repeat(64), filename);
const pending = () => raw(anonymousId).sharedAnnotations?.pending ?? [];
const receipt = crypto.randomUUID();
store.updateDuty(anonymousId, { drills: [drill(day, '等待审批的匿名标注')] });
store.markSharedDutyApproval(anonymousId, pending()[0].id, receipt);
snapshot = { revision: 0, entries: {} };
failWatch = false;
stop = startSharedDutySync();
try {
  await waitUntil(() => approvalChecks === 1);
  answerApprovalStatus!(new Response('offline', { status: 503 }));
  await delay(20);
  assert.equal(pending()[0].submitted, receipt, '请求失败不能清掉本地待审');

  window.dispatchEvent(new Event('online'));
  await waitUntil(() => approvalChecks === 2);
  answerApprovalStatus!(Response.json({ activeIds: [receipt] }));
  await delay(20);
  assert.equal(pending()[0].submitted, receipt, '云端待审的标注应继续保留');

  window.dispatchEvent(new Event('online'));
  await waitUntil(() => approvalChecks === 3);
  const freshReceipt = crypto.randomUUID();
  const otherDate = '2026-11-30';
  const fresh: SharedDutyBatch = { id: crypto.randomUUID(), submitted: freshReceipt, changes: {
    [`drill/${otherDate}/C`]: { expected: null, value: [drill(otherDate, '查询期间的新提交')] },
  } };
  const current = raw(anonymousId);
  useDutyScheduleStore.setState({ duties: [{
    ...current, sharedAnnotations: { ...current.sharedAnnotations, pending: [...pending(), fresh] },
  }] });
  answerApprovalStatus!(Response.json({ activeIds: [] }));
  await waitUntil(() => pending().length === 1);
  assert.equal(pending()[0].submitted, freshReceipt, '旧请求不得清除查询期间的新提交');
  assert(displayed(anonymousId).drills?.some(row => row.name === referenceDrill.name));
  assert(!displayed(anonymousId).drills?.some(row => row.name === '等待审批的匿名标注'));
  console.log('✓ 匿名待审状态：失败保留、云端直接删除后撤下通知和本地标注、保留途中新增提交');
} finally {
  stop();
  for (const resolve of waiters) resolve(new Response(null, { status: 204 }));
  waiters.clear();
}

useDutyScheduleStore.setState({ duties: [] });
const groupingId = store.importDutyWithSha(schedule, 'a'.repeat(64), filename);
snapshot = { revision: 0, entries: {} };
stop = startSharedDutySync();
try {
  await waitUntil(() => waiters.size === 1);
  for (const name of ['匿名第一次修改', '匿名第二次修改']) {
    store.updateDuty(groupingId, { drills: [drill(day, name)] });
    await waitUntil(() => !raw(groupingId).sharedAnnotations?.pending.length
      && displayed(groupingId).drills?.[0]?.name === name);
  }
  assert.equal(anonymousSubmitterIds.length, 2);
  assert.equal(anonymousSubmitterIds[0], anonymousSubmitterIds[1]);
  assert.equal(anonymousSubmitterIds[0], storage.get(`duty-approval-submitter:${base}`));
  console.log('✓ 同一未登录客户端的多份提交使用同一持久分组标识');
} finally {
  stop();
  for (const resolve of waiters) resolve(new Response(null, { status: 204 }));
  waiters.clear();
}
