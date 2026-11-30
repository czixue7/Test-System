import { useDataSourceStore } from '../store/dataSourceStore';
import { useDutyScheduleStore } from '../store/dutyScheduleStore';
import type { SharedDutySnapshot } from '../types';
import { sourceRequest } from './dataSourceRequest';
import { sharedDutyReference } from './sharedDutyAnnotations';

const endpoint = 'api/v1/duty-shared/';
const retryMs = 5000;
const approvalMs = 15000;

function parseSnapshot(snapshot: SharedDutySnapshot) {
  if (!snapshot || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0
    || !snapshot.entries || typeof snapshot.entries !== 'object' || Array.isArray(snapshot.entries)) {
    throw new Error('服务台返回了无效的共享标注');
  }
  return snapshot;
}

/** 审批项用原始相对路径，订阅路径按段编码，这里统一编码后比较。 */
function approvalResource(resourceId: string, relative: string) {
  return [resourceId, ...relative.split('/').map(encodeURIComponent)].join('/');
}

function connect(id: string, filename: string, target: { base: string; resource: string }, token: string) {
  let stopped = false;
  let watching = false;
  let writing = false;
  let ready = false;
  let readTimer: ReturnType<typeof setTimeout> | undefined;
  let writeTimer: ReturnType<typeof setTimeout> | undefined;
  const store = useDutyScheduleStore.getState;
  const current = () => store().getDuty(id)?.sharedAnnotations;
  const active = () => !stopped && store().getDuty(id)?.sourceFilename === filename
    && useDataSourceStore.getState().sources.some(source =>
      source.enabled && source.kind === 'service' && source.url === target.base && source.token === token);
  const options = { base: target.base, token };
  const onError = (error: unknown) => {
    if (active()) store().setSharedDutyError(id, filename, error instanceof Error ? error.message : '共享标注尚未同步');
  };
  const clearError = () => {
    if (active()) store().setSharedDutyError(id, filename, '');
  };

  const watch = async () => {
    if (!active() || watching || readTimer) return;
    watching = true;
    let delay = 0;
    try {
      const basis = current()?.snapshot;
      const revision = ready ? basis?.revision : undefined;
      const path = revision == null ? `sheet/${target.resource}` : `watch/${revision}/${target.resource}`;
      const { status, data } = await sourceRequest<SharedDutySnapshot>(endpoint + path, options);
      if (active() && status === 200) {
        const snapshot = parseSnapshot(data);
        store().receiveSharedDuty(id, filename, snapshot, undefined, { basis });
        ready = true;
        void upload();
      }
    } catch (error) {
      delay = retryMs;
      onError(error);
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
    // 提交修改需要账号：未登录时只提示，等登录后由账号变化触发重试。
    if (!useDataSourceStore.getState().account) {
      store().setSharedDutyError(id, filename, '请先在设置中登录账号，再提交值班表修改');
      return;
    }
    writing = true;
    let delay = 0;
    let retry = true;
    try {
      const { status, data } = await sourceRequest<SharedDutySnapshot & { approvalId?: string }>(
        endpoint + 'sheet/' + target.resource,
        { ...options, method: 'PUT', data: batch },
      );
      if (!active()) return;
      if (status === 202) {
        const approvalId = data?.approvalId;
        if (approvalId) store().markSharedDutyApproval(id, batch.id, approvalId);
        clearError();
        return;
      }
      store().receiveSharedDuty(id, filename, parseSnapshot(data), { id: batch.id, conflict: status === 409 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onError(error);
      // 登录失效或被拒：不停留在 5 秒空转，等重新登录后账号变化再触发。
      if (/登录已失效|请先在设置中登录|管理员开通|没有该操作权限/.test(message)) retry = false;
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

  /** 待审列表变化后清理本地已批复的批次，避免一直显示「待审核」。 */
  const pollApprovals = async () => {
    // 先排下一轮，避免中途提前返回把轮询停掉。
    approvalTimer = setTimeout(() => {
      approvalTimer = undefined;
      void pollApprovals();
    }, approvalMs);
    if (polling || document.visibilityState === 'hidden') return;
    const account = useDataSourceStore.getState().account;
    const duties = useDutyScheduleStore.getState().duties.filter(duty => duty.sharedAnnotations?.pending.some(batch => batch.submitted));
    if (!account || !duties.length) return;
    polling = true;
    try {
      const sources = useDataSourceStore.getState().sources;
      for (const duty of duties) {
        const target = sharedDutyReference(duty.sourceFilename);
        if (!target) continue;
        const source = sources.find(item => item.enabled && item.kind === 'service' && item.url === target.base);
        if (!source) continue;
        const { status, data } = await sourceRequest<{ items: { id: string; resourceId: string; relative: string }[] }>(
          'api/v1/duty-approvals/mine',
          { base: target.base, token: source.token },
        );
        if (status !== 200 || !Array.isArray(data?.items)) continue;
        const ids = data.items
          .filter(item => approvalResource(item.resourceId, item.relative) === target.resource)
          .map(item => item.id);
        useDutyScheduleStore.getState().syncSharedDutyApprovals(duty.id, ids);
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
        connection = connect(duty.id, duty.sourceFilename, target, source.token);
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
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('online', sync);
  sync();
  return () => {
    unsubscribeDuties();
    unsubscribeSources();
    document.removeEventListener('visibilitychange', sync);
    window.removeEventListener('online', sync);
    clearTimeout(approvalTimer);
    approvalTimer = undefined;
    for (const connection of connections.values()) connection.stop();
    connections.clear();
  };
}
