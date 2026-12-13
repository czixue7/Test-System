import { useDataSourceStore } from '../store/dataSourceStore';
import { useDutyScheduleStore } from '../store/dutyScheduleStore';
import type { DutyRules } from '../types';
import { sourceRequest } from './dataSourceRequest';
import { canonicalJson } from './dataSyncMerge';
import { sharedDutyReference } from './sharedDutyAnnotations';

export type RuleDraft = {
  rules: DutyRules;
  revision: number;
  publishedRevision: number;
  pending?: boolean;
  conflict?: boolean;
};

export function draftTarget(filename?: string) {
  const { account, sources, url } = useDataSourceStore.getState();
  const ref = sharedDutyReference(filename);
  if (!ref || account?.role !== 'admin' || !account.token || (account.base ?? url) !== ref.base) return;
  const service = sources.find(s => s.enabled && s.kind === 'service' && s.url === ref.base);
  if (!service) return;
  return {
    key: 'duty-rule-draft:' + JSON.stringify([account.username, ref.base, ref.resource]),
    path: 'api/v1/duty-rule-drafts/' + ref.resource,
    options: { base: ref.base, token: service.token, account: account.token, retryRead: false },
  };
}
type Target = NonNullable<ReturnType<typeof draftTarget>>;
export function cachedDraft(key: string): RuleDraft | undefined {
  const value = localStorage.getItem(key);
  if (!value) return;
  try { return JSON.parse(value); } catch { return; }
}
export function storeDraft(key: string, draft: RuleDraft) {
  localStorage.setItem(key, JSON.stringify(draft));
}
export async function fetchDraft(target: Target) {
  const { status, data } = await sourceRequest<RuleDraft>(target.path, target.options);
  if (status !== 200 || !Number.isSafeInteger(data?.revision) || !data.rules) throw new Error('规则版本无效');
  return data;
}

const active = new Map<string, Promise<void>>();
export const draftEvent = 'duty-rule-sync';
export function syncDraft(target: Target) {
  const { key, options, path } = target;
  const running = active.get(key);
  if (running) return running;
  const raw = localStorage.getItem(key);
  if (!raw || navigator.onLine === false) return Promise.resolve();
  const draft = cachedDraft(key);
  if (!draft?.pending || draft.conflict) return Promise.resolve();
  const task = (async () => {
    const { status, data } = await sourceRequest<{revision: number}>(path, {
      ...options, method: 'PUT', data: { expectedRevision: draft.revision, rules: draft.rules },
    });
    let next: RuleDraft;
    if (status === 409) {
      // 上次请求可能已写入，只是响应在断线时丢失。
      const remote = await fetchDraft(target);
      next = canonicalJson(remote.rules) === canonicalJson(draft.rules)
        ? remote : { ...draft, conflict: true };
    } else {
      if (data?.revision !== draft.revision + 1) throw new Error('草稿版本未确认');
      next = { ...draft, revision: data.revision, pending: false };
    }
    // 发送期间保存的新草稿仍需同步，不能被旧响应覆盖。
    const current = localStorage.getItem(key);
    if (current !== raw) {
      const newer: RuleDraft | null = current && JSON.parse(current);
      if (!newer?.pending || newer.revision !== draft.revision) return;
      next = { ...newer, revision: next.revision, conflict: next.conflict };
    }
    storeDraft(key, next);
  })().catch((e) => {
    window.dispatchEvent(new CustomEvent(draftEvent, { detail: { key, error: String(e) } }));
    throw e;
  }).finally(() => active.delete(key));
  active.set(key, task);
  return task.then(() => { window.dispatchEvent(new CustomEvent(draftEvent, { detail: { key } })); });
}

export function startRuleSync() {
  const retry = () => {
    if (document.hidden || useDataSourceStore.getState().account?.role !== 'admin') return;
    for (const duty of useDutyScheduleStore.getState().duties) {
      const target = draftTarget(duty.sourceFilename);
      if (target) void syncDraft(target).catch(() => { /* 本地草稿保留，稍后重试 */ });
    }
  };
  const unsubscribe = useDataSourceStore.subscribe((state, prev) => {
    if (state.account !== prev.account || state.sources !== prev.sources || state.url !== prev.url) retry();
  });
  window.addEventListener('online', retry);
  document.addEventListener('visibilitychange', retry);
  const timer = window.setInterval(retry, 30000);
  retry();
  return () => {
    unsubscribe();
    window.clearInterval(timer);
    window.removeEventListener('online', retry);
    document.removeEventListener('visibilitychange', retry);
  };
}
