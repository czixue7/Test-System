import { create } from 'zustand';
import type { DutyAnnotation, DutyLogAction, DutyLogEntry, DutyLogStatus } from '../types';
import { getStoreValue, setStoreValue } from '../utils/tauriStore';
import { useDataSourceStore } from './dataSourceStore';

const LOG_STORAGE_KEY = 'duty-operation-logs';
const MAX_LOGS = 600;

const saveLogs = (logs: DutyLogEntry[]) => {
  void setStoreValue(LOG_STORAGE_KEY, logs);
};

interface DutyLogState {
  logs: DutyLogEntry[];
  isLoaded: boolean;
  loadLogs: () => Promise<void>;
  addLogs: (entries: DutyLogEntry[]) => void;
  markSubmitted: (batchId: string, approvalId: string) => void;
  applyDecision: (approvalId: string, approved: string[], rejected: string[], at: number) => void;
  markBatchSettled: (batchId: string, outcome: 'applied' | 'cancelled') => void;
  adjustBatch: (batchId: string, values: Record<string, DutyAnnotation>) => void;
  markReverted: (entryId: string) => void;
  clearLogs: () => void;
}

function updateLogs(updater: (logs: DutyLogEntry[]) => DutyLogEntry[]) {
  const state = useDutyLogStore.getState();
  const next = updater(state.logs);
  if (next === state.logs) return;
  useDutyLogStore.setState({ logs: next });
  saveLogs(next);
}

export const useDutyLogStore = create<DutyLogState>()((set, get) => ({
  logs: [],
  isLoaded: false,

  loadLogs: async () => {
    if (get().isLoaded) return;
    const loaded = await getStoreValue<DutyLogEntry[] | null>(LOG_STORAGE_KEY, null);
    const stored = Array.isArray(loaded) ? loaded : [];
    const existing = get().logs;
    const map = new Map<string, DutyLogEntry>();
    for (const entry of [...existing, ...stored]) if (!map.has(entry.id)) map.set(entry.id, entry);
    const logs = [...map.values()].sort((a, b) => b.time.localeCompare(a.time)).slice(0, MAX_LOGS);
    set({ logs, isLoaded: true });
    if (existing.length) saveLogs(logs);
  },

  addLogs: (entries) => {
    if (!entries.length) return;
    updateLogs(logs => [...entries, ...logs].slice(0, MAX_LOGS));
  },

  markSubmitted: (batchId, approvalId) => {
    updateLogs(logs => {
      let changed = false;
      const next = logs.map(entry => {
        if (entry.batchId !== batchId || entry.approvalId === approvalId) return entry;
        changed = true;
        return { ...entry, approvalId };
      });
      return changed ? next : logs;
    });
  },

  applyDecision: (approvalId, approved, rejected, at) => {
    const approvedSet = new Set(approved);
    const rejectedSet = new Set(rejected);
    updateLogs(logs => {
      let changed = false;
      const revertApproved = new Set<string>();
      const revertRejected = new Map<string, DutyLogStatus>();
      const next = logs.map(entry => {
        if (entry.approvalId !== approvalId) return entry;
        if (entry.key && approvedSet.has(entry.key)) {
          changed = true;
          if (entry.revertOf) revertApproved.add(entry.revertOf);
          return { ...entry, status: 'approved' as DutyLogStatus, reviewedAt: at };
        }
        if (entry.key && rejectedSet.has(entry.key)) {
          changed = true;
          if (entry.revertOf) {
            const original = logs.find(item => item.id === entry.revertOf);
            if (original) revertRejected.set(original.id, original.reviewedAt ? 'approved' : 'pending');
          }
          return { ...entry, status: 'rejected' as DutyLogStatus, reviewedAt: at };
        }
        return entry;
      });
      if (!revertApproved.size && !revertRejected.size) return changed ? next : logs;
      return next.map(entry => {
        if (revertApproved.has(entry.id)) {
          changed = true;
          return { ...entry, status: 'reverted' as DutyLogStatus, revertedAt: new Date(at * 1000).toISOString() };
        }
        const status = revertRejected.get(entry.id);
        if (status) {
          changed = true;
          return { ...entry, status, revertedAt: undefined };
        }
        return entry;
      });    });
  },

  markBatchSettled: (batchId, outcome) => {
    updateLogs(logs => {
      let changed = false;
      const appliedReverts = new Set(logs
        .filter(entry => entry.action === 'revert' && entry.revertOf
          && (entry.status === 'applied' || entry.status === 'approved'))
        .map(entry => entry.revertOf!));
      const next = logs.map(entry => {
        if (entry.batchId !== batchId || entry.status !== 'pending') return entry;
        changed = true;
        if (outcome === 'applied') {
          if (entry.action === 'revert' && entry.revertOf) appliedReverts.add(entry.revertOf);
          return { ...entry, status: 'applied' as DutyLogStatus };
        }
        // 撤回被服务台折叠说明已恢复原值；其余被折叠的修改视为已取消。
        if (entry.action === 'revert' && entry.revertOf) {
          appliedReverts.add(entry.revertOf);
          return { ...entry, status: 'applied' as DutyLogStatus };
        }
        return { ...entry, status: 'cancelled' as DutyLogStatus };
      });
      if (!changed) return logs;
      return next.map(entry => {
        if (!appliedReverts.has(entry.id) || entry.status === 'reverted') return entry;
        return { ...entry, status: 'reverted' as DutyLogStatus, revertedAt: new Date().toISOString() };
      });
    });
  },

  adjustBatch: (batchId, values) => {
    updateLogs(logs => {
      let changed = false;
      const next = logs.map(entry => {
        if (entry.batchId !== batchId || !entry.key || !(entry.key in values)) return entry;
        changed = true;
        return { ...entry, after: values[entry.key] };
      });
      return changed ? next : logs;
    });
  },

  markReverted: (entryId) => {
    updateLogs(logs => {
      let changed = false;
      const next = logs.map(entry => {
        if (entry.id !== entryId || entry.status === 'reverted') return entry;
        changed = true;
        return { ...entry, status: 'reverted' as DutyLogStatus, revertedAt: new Date().toISOString() };
      });
      return changed ? next : logs;
    });
  },

  clearLogs: () => {
    set({ logs: [] });
    saveLogs([]);
  },
}));

export function operatorInfo() {
  const account = useDataSourceStore.getState().account;
  if (!account) return { operator: '未登录用户', operatorRole: 'anonymous' as const };
  return {
    operator: `${account.username}（${account.role === 'admin' ? '管理员' : '成员'}）`,
    operatorRole: account.role,
  };
}

export function recordDutyLogs(input: {
  dutyId: string;
  dutyName: string;
  action: DutyLogAction;
  actionLabel: string;
  detail?: string;
  changes?: Array<{ key?: string; before?: DutyAnnotation; after?: DutyAnnotation }>;
  status: DutyLogStatus;
  shared: boolean;
  batchId?: string;
  approvalId?: string;
  revertOf?: string;
  snapshot?: DutyLogEntry['snapshot'];
}) {
  const { operator, operatorRole } = operatorInfo();
  const operationId = crypto.randomUUID();
  const time = new Date().toISOString();
  const changes = input.changes?.length ? input.changes : [{ key: undefined, before: undefined, after: undefined }];
  const entries: DutyLogEntry[] = changes.map(change => ({
    id: crypto.randomUUID(),
    operationId,
    time,
    dutyId: input.dutyId,
    dutyName: input.dutyName,
    action: input.action,
    actionLabel: input.actionLabel,
    detail: input.detail,
    key: change.key,
    before: change.before,
    after: change.after,
    status: input.status,
    operator,
    operatorRole,
    batchId: input.batchId,
    approvalId: input.approvalId,
    revertOf: input.revertOf,
    shared: input.shared,
    snapshot: input.snapshot,
  }));
  useDutyLogStore.getState().addLogs(entries);
  return operationId;
}
