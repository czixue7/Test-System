import React, { useEffect, useMemo, useState } from 'react';
import { useBackNavigation } from '../hooks/useBackNavigation';
import { useSafeArea } from '../hooks/useSafeArea';
import { useToast } from '../hooks/useToast';
import Modal from '../components/Modal';
import { useDataSourceStore } from '../store/dataSourceStore';
import { useDutyScheduleStore } from '../store/dutyScheduleStore';
import { recordDutyLogs, useDutyLogStore } from '../store/dutyLogStore';
import { annotationLines, approvalDifferences } from '../utils/dutyApprovalComparison';
import { dutyWithSharedAnnotations, roleKey, sharedDutyReference, shiftKey, drillKey } from '../utils/sharedDutyAnnotations';
import type { DutyAnnotation, DutyDrill, DutyLogEntry, DutyLogStatus, DutyRoleAssignment, DutySchedule, DutyShift } from '../types';

const STATUS_LABEL: Record<DutyLogStatus, string> = {
  applied: '已生效',
  pending: '待审批',
  approved: '已通过',
  rejected: '已驳回',
  reverted: '已撤回',
  cancelled: '已取消',
};

const STATUS_STYLE: Record<DutyLogStatus, string> = {
  applied: 'bg-teal-500/10 text-teal-700 dark:text-teal-300',
  pending: 'bg-amber-500/10 text-amber-700 dark:text-amber-300',
  approved: 'bg-teal-500/10 text-teal-700 dark:text-teal-300',
  rejected: 'bg-rose-500/10 text-rose-700 dark:text-rose-300',
  reverted: 'bg-gray-500/10 text-gray-600 dark:text-gray-300',
  cancelled: 'bg-gray-500/10 text-gray-600 dark:text-gray-300',
};

type FilterKey = 'all' | 'pending' | 'approved' | 'rejected' | 'reverted' | 'applied';

const FILTERS: Array<{ key: FilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'pending', label: '待审批' },
  { key: 'approved', label: '已通过' },
  { key: 'rejected', label: '已驳回' },
  { key: 'reverted', label: '已撤回' },
  { key: 'applied', label: '已生效' },
];

function formatTime(value?: string | number) {
  if (value === undefined) return '';
  const date = typeof value === 'number' ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function keyTitle(key?: string) {
  if (!key) return '';
  const [type, date, group, shift] = key.split('/');
  const labels = [date];
  if (type !== 'shift') labels.push(group ? `${group} 班` : '长白班');
  if (type === 'role') labels.push(shift === 'night' ? '夜班' : '白班');
  labels.push(type === 'role' ? '岗位分工' : type === 'drill' ? '演练安排' : '班次安排');
  return labels.join(' · ');
}

function revertUpdates(duty: DutySchedule, key: string, before: DutyAnnotation): Partial<DutySchedule> | null {
  if (key.startsWith('role/')) {
    const roles = (duty.roles ?? []).filter(role => roleKey(role) !== key);
    if (before && !Array.isArray(before)) roles.push(before as DutyRoleAssignment);
    return { roles };
  }
  if (key.startsWith('drill/')) {
    const drills = (duty.drills ?? []).filter(item => drillKey(item) !== key);
    if (Array.isArray(before)) drills.push(...(before as DutyDrill[]));
    return { drills };
  }
  if (key.startsWith('shift/')) {
    const shifts = duty.shifts.filter(item => shiftKey(item) !== key);
    if (Array.isArray(before)) shifts.push(...(before as DutyShift[]));
    return { shifts };
  }
  return null;
}

function canRevert(entry: DutyLogEntry) {
  if (entry.status === 'reverted' || entry.status === 'rejected' || entry.status === 'cancelled') return false;
  if (entry.action === 'revert' || entry.action === 'approve' || entry.action === 'reject') return false;
  if (entry.action === 'delete' || entry.action === 'download') return true;
  if (entry.action === 'import' || entry.action === 'forecast') return true;
  return !!entry.key && (entry.before !== undefined || entry.after !== undefined);
}

function LogDiff({ entry }: { entry: DutyLogEntry }) {
  if (!entry.key || (entry.before === undefined && entry.after === undefined)) return null;
  const changes = approvalDifferences(annotationLines(entry.before), annotationLines(entry.after));
  if (!changes.length) return null;
  return (
    <ul className="mt-2 divide-y divide-gray-200 rounded-lg bg-gray-50 px-3 dark:divide-gray-700 dark:bg-gray-900/60">
      {changes.map(({ label, from, to }, index) => (
        <li key={index} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2 text-sm">
          <span className="min-w-0 break-words font-medium text-gray-700 dark:text-gray-200">{label}</span>
          {from !== undefined && to !== undefined ? (
            <span className="min-w-0 break-words whitespace-pre-wrap text-gray-700 dark:text-gray-200">
              <span className="sr-only">原内容：</span>{from}
              <span aria-hidden="true" className="mx-2 text-gray-500 dark:text-gray-300">→</span>
              <span className="font-semibold text-teal-700 dark:text-teal-300"><span className="sr-only">改后内容：</span>{to}</span>
            </span>
          ) : (
            <span className="min-w-0 break-words whitespace-pre-wrap text-gray-800 dark:text-gray-100">
              <span className="mr-2 text-xs font-medium text-gray-600 dark:text-gray-300">{to !== undefined ? '新增' : '移除'}</span>
              <span>{to ?? from}</span>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

const DutyLogs: React.FC = () => {
  const handleGoBack = useBackNavigation('/profile');
  const safeArea = useSafeArea();
  const { showSuccess, showError } = useToast();
  const logs = useDutyLogStore(state => state.logs);
  const isLoaded = useDutyLogStore(state => state.isLoaded);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [dutyFilter, setDutyFilter] = useState<string>('all');
  const [confirming, setConfirming] = useState<DutyLogEntry | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearCount, setClearCount] = useState(0);

  useEffect(() => {
    if (!isLoaded) void useDutyLogStore.getState().loadLogs();
  }, [isLoaded]);

  const dutyNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of logs) map.set(entry.dutyId, entry.dutyName);
    return [...map.entries()];
  }, [logs]);

  const visible = useMemo(() => logs.filter(entry => {
    if (dutyFilter !== 'all' && entry.dutyId !== dutyFilter) return false;
    if (filter === 'all') return true;
    return entry.status === filter;
  }), [logs, filter, dutyFilter]);

  const revert = (entry: DutyLogEntry) => {
    const store = useDutyScheduleStore.getState();
    const logStore = useDutyLogStore.getState();
    const duty = store.getDuty(entry.dutyId);
    const recordRevert = (
      status: DutyLogStatus, shared: boolean, batchId?: string,
      changes?: Array<{ key?: string; before?: DutyAnnotation; after?: DutyAnnotation }>,
    ) => {
      recordDutyLogs({
        dutyId: entry.dutyId, dutyName: entry.dutyName, action: 'revert', actionLabel: '撤回操作',
        detail: `撤回：${entry.detail || entry.actionLabel}`,
        changes, status, shared, batchId, revertOf: entry.id,
      });
    };

    if (entry.action === 'delete' || entry.action === 'download') {
      if (entry.action === 'download' && !entry.snapshot) {
        const later = logs.some(item => item.dutyId === entry.dutyId && item.time > entry.time
          && item.action !== 'revert' && item.status !== 'reverted' && item.status !== 'cancelled');
        if (later) { showError('该值班表之后还有操作记录，请先撤回后续操作'); return; }
        if (duty) store.deleteDuty(entry.dutyId);
        logStore.markReverted(entry.id);
        recordRevert('applied', false);
        showSuccess('已撤回，值班表已移除');
        setConfirming(null);
        return;
      }
      if (!entry.snapshot) { showError('缺少操作前的快照，无法撤回'); return; }
      if (entry.action === 'download') {
        const later = logs.some(item => item.dutyId === entry.dutyId && item.time > entry.time
          && item.action !== 'revert' && item.status !== 'reverted' && item.status !== 'cancelled');
        if (later) { showError('该值班表之后还有操作记录，请先撤回后续操作'); return; }
      }
      store.restoreDuty(entry.snapshot);
      logStore.markReverted(entry.id);
      recordRevert('applied', false);
      showSuccess(entry.action === 'delete' ? '已恢复被删除的值班表' : '已恢复到更新前的值班表');
      setConfirming(null);
      return;
    }

    if (entry.action === 'import' || entry.action === 'forecast') {
      const later = logs.some(item => item.dutyId === entry.dutyId && item.time > entry.time
        && item.action !== 'revert' && item.status !== 'reverted' && item.status !== 'cancelled');
      if (later) { showError('该值班表之后还有操作记录，请先撤回后续操作'); return; }
      if (duty) store.deleteDuty(entry.dutyId);
      logStore.markReverted(entry.id);
      recordRevert('applied', false);
      showSuccess('已撤回，值班表已移除');
      setConfirming(null);
      return;
    }

    if (!duty) { showError('值班表已不存在，无法撤回'); return; }
    if (!entry.key || (entry.before === undefined && entry.after === undefined)) {
      showError('该记录缺少变更内容，无法撤回');
      return;
    }
    const shared = !!sharedDutyReference(duty.sourceFilename);
    const account = useDataSourceStore.getState().account;
    const isAdmin = account?.role === 'admin' && !!account.token;
    const pending = shared && !isAdmin;

    // 尚未提交审核的共享修改：直接从待提交批次移除。
    if (shared && entry.status === 'pending' && entry.batchId && !entry.approvalId) {
      store.cancelPendingChange(duty.id, entry.batchId, entry.key);
      const stillPending = store.getDuty(duty.id)?.sharedAnnotations?.pending
        .some(batch => batch.id === entry.batchId && entry.key! in batch.changes);
      if (!stillPending) {
        logStore.markReverted(entry.id);
        recordRevert('applied', true);
        showSuccess('已撤回未提交的修改');
        setConfirming(null);
        return;
      }
    }

    const currentDuty = dutyWithSharedAnnotations(duty);
    const updates = revertUpdates(currentDuty, entry.key, entry.before ?? null);
    if (!updates) { showError('无法撤回该类型的修改'); return; }
    const previousBatchId = duty.sharedAnnotations?.pending.slice(-1)[0]?.id;
    store.updateDuty(duty.id, updates, currentDuty);
    const lastBatch = store.getDuty(duty.id)?.sharedAnnotations?.pending.slice(-1)[0];
    const batchId = pending && lastBatch && lastBatch.id !== previousBatchId ? lastBatch.id : undefined;
    if (pending && !batchId) {
      // 当前值已经与原值一致，无需再提交审批。
      logStore.markReverted(entry.id);
      recordRevert('applied', shared);
      showSuccess('当前内容已与原值一致，无需撤回');
      setConfirming(null);
      return;
    }
    recordRevert(pending ? 'pending' : 'applied', shared, batchId, [
      { key: entry.key, before: entry.after, after: entry.before ?? null },
    ]);
    if (!pending) logStore.markReverted(entry.id);
    showSuccess(pending ? '撤回已提交管理员审核，等待批准' : '已撤回修改');
    setConfirming(null);
  };

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900" style={{ paddingTop: safeArea.top + 36, paddingBottom: safeArea.bottom + 24 }}>
      <header
        className="fixed top-0 left-0 right-0 z-40 bg-white dark:bg-gray-900 border-b border-gray-100 dark:border-gray-800"
        style={{ paddingTop: safeArea.top }}
      >
        <div className="relative max-w-lg mx-auto px-4 h-9 flex items-center justify-between">
          <button onClick={handleGoBack} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 dark:text-gray-300">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
          </button>
          <h1 className="text-base font-semibold text-gray-800 dark:text-white">操作记录</h1>
          <button
            type="button"
            onClick={() => { setClearCount(logs.length); setConfirmClear(true); }}
            disabled={logs.length === 0}
            aria-label="清空操作记录"
            title="清空操作记录"
            className="w-8 h-8 flex items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 hover:text-red-500 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-gray-500 dark:text-gray-300 dark:hover:bg-gray-800 dark:hover:text-red-400"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
          </button>
        </div>
      </header>

      <div className="max-w-lg mx-auto px-4 py-4 space-y-3">
        <div className="flex flex-wrap gap-1.5">
          {FILTERS.map(item => (
            <button key={item.key} type="button" onClick={() => setFilter(item.key)}
              className={`rounded-full px-3 py-1 text-xs font-medium ${filter === item.key
                ? 'bg-blue-500 text-white'
                : 'bg-white text-gray-600 dark:bg-gray-800 dark:text-gray-300'}`}>
              {item.label}
            </button>
          ))}
        </div>
        {dutyNames.length > 1 && (
          <select value={dutyFilter} onChange={event => setDutyFilter(event.target.value)}
            className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200">
            <option value="all">全部值班表</option>
            {dutyNames.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        )}

        {visible.length === 0 ? (
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm p-8 text-center">
            <p className="text-sm text-gray-500 dark:text-gray-400">暂无操作记录</p>
          </div>
        ) : (
          <div className="space-y-2">
            {visible.map(entry => (
              <div key={entry.id} className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm border border-gray-100 dark:border-gray-700 p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-semibold text-gray-800 dark:text-gray-100">{entry.actionLabel}</span>
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_STYLE[entry.status]}`}>
                        {entry.status === 'pending' && !entry.approvalId ? '待提交' : STATUS_LABEL[entry.status]}
                      </span>
                    </div>
                    <p className="mt-0.5 break-words text-xs text-gray-500 dark:text-gray-400">
                      {entry.dutyName} · {formatTime(entry.time)} · {entry.operator}
                    </p>
                    {entry.detail && <p className="mt-1 break-words text-xs text-gray-700 dark:text-gray-200">{entry.detail}</p>}
                    {entry.key && <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{keyTitle(entry.key)}</p>}
                    {entry.reviewedAt && (
                      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">审批时间：{formatTime(entry.reviewedAt)}</p>
                    )}
                    {entry.revertedAt && (
                      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">撤回时间：{formatTime(entry.revertedAt)}</p>
                    )}
                  </div>
                  {canRevert(entry) && (
                    <button type="button" onClick={() => { setConfirming(entry); setConfirmOpen(true); }}
                      className="shrink-0 rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-700 dark:text-rose-300">
                      撤回
                    </button>
                  )}
                </div>
                <LogDiff entry={entry} />
              </div>
            ))}
          </div>
        )}
      </div>

      <Modal open={confirmClear} onClose={() => setConfirmClear(false)} className="w-full max-w-sm rounded-2xl p-5 shadow-2xl">
        <h3 className="text-base font-semibold text-gray-800 dark:text-white">清空操作记录</h3>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
          将清空全部 {clearCount} 条操作记录，清空后无法恢复，也不会撤回已生效的修改。
        </p>
        <div className="mt-4 flex gap-2">
          <button type="button" onClick={() => setConfirmClear(false)}
            className="flex-1 rounded-lg bg-gray-100 py-2.5 text-sm font-medium text-gray-700 dark:bg-gray-700 dark:text-gray-200">取消</button>
          <button type="button" onClick={() => {
            useDutyLogStore.getState().clearLogs();
            setConfirmClear(false);
            showSuccess('操作记录已清空');
          }}
            className="flex-1 rounded-lg bg-rose-500 py-2.5 text-sm font-medium text-white">确认清空</button>
        </div>
      </Modal>

      <Modal open={confirmOpen} onClose={() => setConfirmOpen(false)} className="w-full max-w-sm rounded-2xl p-5 shadow-2xl">
        {confirming && (
          <>
            <h3 className="text-base font-semibold text-gray-800 dark:text-white">确认撤回</h3>
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
              将撤回「{confirming.actionLabel}」：{confirming.detail || confirming.dutyName}。
              {confirming.shared && confirming.status !== 'pending' && '共享值班表的撤回需要管理员批准。'}
              {confirming.shared && confirming.status === 'pending' && !confirming.approvalId && '该修改尚未提交审核，撤回后直接恢复原值。'}
            </p>
            <div className="mt-4 flex gap-2">
              <button type="button" onClick={() => setConfirmOpen(false)}
                className="flex-1 rounded-lg bg-gray-100 py-2.5 text-sm font-medium text-gray-700 dark:bg-gray-700 dark:text-gray-200">取消</button>
              <button type="button" onClick={() => { setConfirmOpen(false); revert(confirming); }}
                className="flex-1 rounded-lg bg-rose-500 py-2.5 text-sm font-medium text-white">确认撤回</button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
};

export default DutyLogs;
