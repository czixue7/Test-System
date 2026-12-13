import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';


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
const { draftTarget, cachedDraft, storeDraft, syncDraft, startRuleSync } = await import('../src/utils/dutyRuleSync');
const { emptyDutyRules } = await import('../src/utils/dutyRules');
const base = 'https://service.test/prefix';
const source = useDataSourceStore.getState();
source.configure(base, 'offline-test-service-token', 'local-test');
const filename = 'service:' + encodeURIComponent(base) + ':duty/sample.json';
const admin = { username: 'alice', role: 'admin' as const, token: 'account-token', base };
assert.equal(draftTarget(filename), undefined);
source.setAccount({ ...admin, role: 'member' });
assert.equal(draftTarget(filename), undefined);
source.setAccount(admin);
assert.equal(draftTarget(filename.replace('service.test','other.test')), undefined);
const target = draftTarget(filename)!;
useDutyScheduleStore.setState({ duties: [{sourceFilename: filename} as import('../src/types').DutySchedule] });
const draft = { revision: 3, publishedRevision: 2, rules: emptyDutyRules(), pending: true };
storeDraft(target.key, draft);
assert.ok(!storage.get(target.key)?.includes(admin.token));
source.setAccount({ ...admin, username: 'bob' });
assert.equal(cachedDraft(draftTarget(filename)!.key), undefined);
source.setAccount(admin);
let online = false;
Object.defineProperty(navigator, 'onLine', { get: () => online });
let revision = 3;
let writes = 0;
let loseAck = false;
globalThis.fetch = async (url, options) => {
  assert.equal(url, base + '/api/v1/duty-rule-drafts/duty/sample.json');
  if (options?.method === 'GET') return Response.json({ rules: { ...draft.rules, updatedAt: loseAck ? 0 : 123 }, revision, publishedRevision: 2 });
  assert.equal(options?.method, 'PUT');
  if (JSON.parse(String(options.body)).expectedRevision !== revision) return Response.json({}, {status: 409});
  writes++;
  revision++;
  if (loseAck) throw new Error('Failed to fetch');
  return Response.json({revision});
};
Object.assign(window, {setInterval, clearInterval});
const stop = startRuleSync();
await syncDraft(target);
assert.equal(writes, 0);
online = true;
window.dispatchEvent(new Event('online'));
await delay(30);
assert.equal(writes, 1);
assert.equal(cachedDraft(target.key)?.revision, 4);
assert.equal(cachedDraft(target.key)?.pending, false);
stop();
storeDraft(target.key, draft);
await syncDraft(target);
assert.equal(cachedDraft(target.key)?.conflict, true);
assert.equal(writes, 1);
loseAck = true;
storeDraft(target.key, { ...draft, revision });
await assert.rejects(syncDraft(target));
assert.equal(cachedDraft(target.key)?.pending, true);
await syncDraft(target);
assert.equal(cachedDraft(target.key)?.revision, 5);
assert.ok(!cachedDraft(target.key)?.pending);
assert.equal(writes, 2);
console.log('管理员隔离、离线保存、重连同步、版本冲突及写入回执丢失验证通过');
