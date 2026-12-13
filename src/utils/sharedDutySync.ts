import { useDataSourceStore } from '../store/dataSourceStore';
import { useDutyScheduleStore } from '../store/dutyScheduleStore';
import type { DutyAnnotation, SharedDutySnapshot } from '../types';
import { sourceRequest } from './dataSourceRequest';
import { sharedDutyReference } from './sharedDutyAnnotations';

const endpoint = 'api/v1/duty-shared/';
const retryMs = 5000;
const pollMs = 5000;
const approvalMs = 15000;
const submitFailure = '标注提交失败：';
const anonymousSubmitters = new Map<string, string>();

function anonymousSubmitter(base: string) {
  const key = `duty-approval-submitter:${base}`;
  const previous = anonymousSubmitters.get(key);
  if (previous) return previous;
  let id: string = crypto.randomUUID();
  try {
    const saved = localStorage.getItem(key);
    if (saved && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(saved)) {
      id = saved;
    } else {
      localStorage.setItem(key, id);
    }
  } catch {
    // 禁用本地存储时，当前会话内仍使用同一个标识。
  }
  anonymousSubmitters.set(key, id);
  return id;
}

function parseSnapshot(snapshot: SharedDutySnapshot) {
  if (!snapshot || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0
    || !snapshot.entries || typeof snapshot.entries !== 'object' || Array.isArray(snapshot.entries)) {
    throw new Error('服务台返回了无效的共享标注');
  }
  return snapshot;
}

function connect(id: string, filename: string, target: { base: string; resource: string }, token: string,
  refreshApprovals: () => void) {
  let stopped = false;
  let watching = false;
  let writing = false;
  let ready = false;
  let pollSnapshots = false;
  let readTimer: ReturnType<typeof setTimeout> | undefined;
  let writeTimer: ReturnType<typeof setTimeout> | undefined;
  const store = useDutyScheduleStore.getState;
  const current = () => store().getDuty(id)?.sharedAnnotations;
  const active = () => !stopped && store().getDuty(id)?.sourceFilename === filename
    && useDataSourceStore.getState().sources.some(source =>
      source.enabled && source.kind === 'service' && source.url === target.base && source.token === token);
  const options = { base: target.base, token };
  const onError = (error: unknown, prefix: string) => {
    if (active()) store().setSharedDutyError(id, filename, prefix + (error instanceof Error ? error.message : '请稍后重试'));
  };
  const clearError = () => {
    if (active() && current()?.error) store().setSharedDutyError(id, filename, '');
  };
  const clearReadError = () => {
    if (!current()?.error?.startsWith(submitFailure)) clearError();
  };

  const watch = async () => {
    if (!active() || watching || readTimer) return;
    watching = true;
    let delay = pollSnapshots ? pollMs : 0;
    const basis = current()?.snapshot;
    const revision = ready && !pollSnapshots ? basis?.revision : undefined;
    const subscribed = revision != null;
    try {
      const path = revision == null ? `sheet/${target.resource}` : `watch/${revision}/${target.resource}`;
      const { status, data } = await sourceRequest<SharedDutySnapshot>(endpoint + path, {
        ...options, retryRead: !subscribed,
      });
      if (active() && status === 200) {
        const snapshot = parseSnapshot(data);
        store().receiveSharedDuty(id, filename, snapshot, undefined, { basis });
        clearReadError();
        ready = true;
        void upload();
      } else if (active() && subscribed && status === 204) {
        // A successful empty long poll means the connection is working.
        clearReadError();
      }
    } catch (error) {
      if (subscribed) {
        // Some proxies cut off idle responses. Confirm connectivity with a short snapshot request.
        pollSnapshots = true;
      } else {
        delay = retryMs;
        if (!current()?.error?.startsWith(submitFailure)) onError(error, '读取共享标注失败：');
      }
    } finally {
      watching = false;
      if (active()) {
        readTimer = setTimeout(() => {
          readTimer = undefined;
          void watch();
        }, delay);
      }
    }
  };

  const upload = async () => {
    if (!active() || !ready || writing || writeTimer) return;
    const local = current();
    // 已提交审核的批次不再重发，等管理员批复或驳回。
    const batch = local?.pending.find(item => !item.submitted);
    if (!local?.snapshot || !batch || local.conflict) return;
    writing = true;
    let delay = 0;
    let retry = true;
    try {
      const account = useDataSourceStore.getState().account;
      const { status, data } = await sourceRequest<SharedDutySnapshot & { approvalId?: string }>(
        endpoint + 'sheet/' + target.resource,
        { ...options, method: 'PUT', data: account ? batch : {
          ...batch, anonymousSubmitter: anonymousSubmitter(target.base),
        } },
      );
      if (!active()) return;
      if (status === 202) {
        const approvalId = data?.approvalId;
        if (approvalId) store().markSharedDutyApproval(id, batch.id, approvalId);
        clearError();
        refreshApprovals();
        return;
      }
      store().receiveSharedDuty(id, filename, parseSnapshot(data), { id: batch.id, conflict: status === 409 });
      if (status !== 409) clearError();
      if (status === 200 && local.pending.some(item => item.submitted)) refreshApprovals();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onError(error, submitFailure);
      // 登录失效或被拒：不停留在 5 秒空转，等账号变化再触发。
      if (/登录已失效|管理员开通|没有该操作权限/.test(message)) retry = false;
      else delay = retryMs;
    } finally {
      writing = false;
      if (active() && retry) {
        writeTimer = setTimeout(() => {
          writeTimer = undefined;
          void upload();
        }, delay);
      }
    }
  };

  return {
    token,
    filename,
    kick() { void watch(); void upload(); },
    stop() { stopped = true; clearTimeout(readTimer); clearTimeout(writeTimer); },
  };
}

export function startSharedDutySync() {
  const connections = new Map<string, ReturnType<typeof connect>>();
  let approvalTimer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  let stopped = false;

  const pollApprovals = async () => {
    if (stopped) return;
    clearTimeout(approvalTimer);
    approvalTimer = setTimeout(() => {
      approvalTimer = undefined;
      void pollApprovals();
    }, approvalMs);
    if (polling || document.visibilityState === 'hidden') return;
    const account = useDataSourceStore.getState().account;
    const duties = useDutyScheduleStore.getState().duties
      .filter(duty => duty.sharedAnnotations?.pending.some(batch => batch.submitted));
    if (!duties.length) return;
    polling = true;
    try {
      const sources = useDataSourceStore.getState().sources;
      for (const duty of duties) {
        const filename = duty.sourceFilename;
        const target = sharedDutyReference(filename);
        if (!target || !filename || stopped) continue;
        const source = sources.find(item => item.enabled && item.kind === 'service' && item.url === target.base);
        if (!source) continue;
        const [resourceId, ...segments] = target.resource.split('/');
        const relative = segments.map(decodeURIComponent).join('/');
        const submitted = (duty.sharedAnnotations?.pending ?? []).flatMap(batch =>
          batch.submitted ? [{ id: batch.submitted, batchId: batch.id }] : [],
        );
        const options = { base: target.base, token: source.token };
        const isCurrent = () => !stopped && useDataSourceStore.getState().sources.some(entry =>
          entry.id === source.id && entry.enabled && entry.kind === 'service'
          && entry.url === source.url && entry.token === source.token);
        for (let start = 0; start < submitted.length && isCurrent(); start += 200) {
          const submissions = submitted.slice(start, start + 200);
          const checkedIds = submissions.map(submission => submission.id);
          try {
            type Adjusted = Record<string, Record<string, DutyAnnotation>>;
            const { status, data } = await sourceRequest<{ activeIds: string[]; adjusted?: Adjusted; adjustedBefore?: Adjusted }>('api/v1/duty-approvals/status', {
              ...options, method: 'POST', data: { resourceId, relative, submissions },
            });
            if (status === 200 && Array.isArray(data?.activeIds) && data.activeIds.every(id => checkedIds.includes(id))
              && isCurrent()) {
              const validAdjustments = (values?: Adjusted) => Object.fromEntries(
                Object.entries(values ?? {}).filter(([id, annotations]) => data.activeIds.includes(id)
                  && annotations && typeof annotations === 'object' && !Array.isArray(annotations)),
              );
              useDutyScheduleStore.getState().syncSharedDutyApprovals(duty.id, filename, checkedIds, data.activeIds,
                validAdjustments(data.adjusted), validAdjustments(data.adjustedBefore));
            }
          } catch (error) {
            // 旧服务台仅为登录账号提供查询接口。网络错误不能视为待审列表为空。
            if (!account || !(error instanceof Error) || !error.message.includes('电脑服务接口不存在')) continue;
            try {
              const { status, data } = await sourceRequest<{ items: { id: string }[] }>('api/v1/duty-approvals/mine', {
                ...options, account: account.token,
              });
              if (status === 200 && Array.isArray(data?.items) && data.items.every(item => typeof item?.id === 'string')
                && isCurrent() && useDataSourceStore.getState().account?.token === account.token) {
                useDutyScheduleStore.getState().syncSharedDutyApprovals(duty.id, filename, checkedIds, data.items.map(item => item.id));
              }
            } catch {
              // 保留状态，下一轮重试。
            }
          }
        }
      }
    } catch {
      // 待审列表读取失败不影响主同步，下一轮再试。
    } finally {
      polling = false;
    }
  };

  const sync = () => {
    const sources = useDataSourceStore.getState().sources;
    const activeIds = new Set<string>();
    for (const duty of useDutyScheduleStore.getState().duties) {
      const target = sharedDutyReference(duty.sourceFilename);
      if (!target || !duty.sourceFilename || document.visibilityState === 'hidden') continue;
      const source = sources.find(item => item.enabled && item.kind === 'service' && item.url === target.base);
      if (!source) continue;
      activeIds.add(duty.id);
      let connection = connections.get(duty.id);
      if (connection?.token !== source.token || connection?.filename !== duty.sourceFilename) {
        connection?.stop();
        connection = connect(duty.id, duty.sourceFilename, target, source.token, () => {
          if (!polling) void pollApprovals();
        });
        connections.set(duty.id, connection);
      }
      connection.kick();
    }
    for (const [id, connection] of connections) {
      if (activeIds.has(id)) continue;
      connection.stop();
      connections.delete(id);
    }
    if (!approvalTimer) void pollApprovals();
  };
  const unsubscribeDuties = useDutyScheduleStore.subscribe(sync);
  const unsubscribeSources = useDataSourceStore.subscribe(sync);
  const refresh = () => {
    sync();
    if (!polling) void pollApprovals();
  };
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('online', refresh);
  sync();
  return () => {
    unsubscribeDuties();
    unsubscribeSources();
    stopped = true;
    document.removeEventListener('visibilitychange', refresh);
    window.removeEventListener('online', refresh);
    clearTimeout(approvalTimer);
    approvalTimer = undefined;
    for (const connection of connections.values()) connection.stop();
    connections.clear();
  };
}
