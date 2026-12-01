import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useBackNavigation } from '../hooks/useBackNavigation';
import { useSafeArea } from '../hooks/useSafeArea';
import { useDataSourceStore } from '../store/dataSourceStore';
import { sourceRequest } from '../utils/dataSourceRequest';
import type { DutyAnnotation, DutyDrill, DutyRoleAssignment, DutyShift } from '../types';

/** 服务台返回的待审修改：changes 为提交值，current 为共享版本当前值。 */
interface ApprovalItem {
  id: string;
  batchId: string;
  accountName: string;
  relative: string;
  revision: number;
  targetRevision: number;
  createdAt: number;
  changes: Record<string, DutyAnnotation>;
  current: Record<string, DutyAnnotation>;
}

interface DecideResult {
  revision: number;
  applied: string[];
  skipped: string[];
}

const formatTime = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString('zh-CN', { hour12: false });

const shiftLabel: Record<string, string> = {
  morning: '早班',
  noon: '中班',
  night: '夜班',
  allday: '全天',
};

/** 把一条标注压成一行可读文本，避免整段 JSON 挤在一起看不懂。 */
function preview(value: unknown): string {
  if (value === null || value === undefined) return '（无）';
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) {
    if (!value.length) return '（空）';
    return value.map(preview).join(' / ');
  }
  if ('shiftType' in value) {
    const shift = value as unknown as DutyShift;
    const parts = [shift.date, shiftLabel[shift.shiftType] ?? shift.shiftType];
    if (shift.group !== undefined) parts.push(shift.group ? `${shift.group} 组` : '长白班');
    if (shift.personInCharge) parts.push(`负责人 ${shift.personInCharge}`);
    if (shift.tasks?.length) parts.push(shift.tasks.join('、'));
    return parts.filter(Boolean).join(' · ');
  }
  if ('posts' in value) {
    const role = value as unknown as DutyRoleAssignment;
    const parts = [role.date, `${role.group} 组`, shiftLabel[role.shiftType] ?? role.shiftType];
    if (role.leader) parts.push(`${role.leaderLabel ?? '值班长'} ${role.leader}`);
    const posts = (role.posts ?? []).map((post) => `${post.name || '(空)'} ${post.person || '(空)'}`);
    if (posts.length) parts.push(posts.join('、'));
    return parts.join(' · ');
  }
  const drill = value as unknown as DutyDrill;
  return [drill.date, drill.group ? `${drill.group} 组` : '', drill.name].filter(Boolean).join(' · ');
}

const DutyApprovals: React.FC = () => {
  const navigate = useNavigate();
  const handleGoBack = useBackNavigation('/');
  const safeArea = useSafeArea();
  const { sources, syncSourceId, account } = useDataSourceStore();
  // 优先用当前同步来源，没选定时退回第一个启用的电脑服务。
  const service = sources.find(
    (s) => s.id === syncSourceId && s.enabled && s.kind === 'service',
  ) ?? sources.find((s) => s.enabled && s.kind === 'service');
  const isAdmin = account?.role === 'admin';

  const [items, setItems] = useState<ApprovalItem[]>([]);
  const [activeId, setActiveId] = useState('');
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!service || !isAdmin) return;
    try {
      const { data } = await sourceRequest<{ items: ApprovalItem[] }>('api/v1/duty-approvals', {
        base: service.url,
        token: service.token,
      });
      const list = Array.isArray(data?.items) ? data.items : [];
      setItems(list);
      setError('');
      setActiveId((current) => (list.some((item) => item.id === current) ? current : ''));
    } catch (e) {
      setItems([]);
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [service?.url, service?.token, isAdmin]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 15000);
    return () => clearInterval(timer);
  }, [load]);

  const active = useMemo(() => items.find((item) => item.id === activeId), [items, activeId]);
  const keys = useMemo(() => (active ? Object.keys(active.changes).sort() : []), [active]);

  useEffect(() => {
    // 展开一项时默认全选，管理员可逐条取消。
    setChecked(new Set(keys));
    setMessage('');
  }, [activeId, keys.join('|')]);

  const toggle = (key: string, on: boolean) => {
    setChecked((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const decide = async (approve: string[]) => {
    if (!active || !service) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const { data } = await sourceRequest<DecideResult>(
        `api/v1/duty-approvals/${encodeURIComponent(active.id)}/decide`,
        { base: service.url, token: service.token, method: 'POST', data: { approve } },
      );
      setMessage(
        approve.length
          ? `已通过 ${data.applied.length} 条，共享版本更新为 r${data.revision}`
          : `已驳回 ${data.skipped.length} 条修改`,
      );
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900" style={{ paddingTop: safeArea.top + 36 }}>
      <header
        className="fixed top-0 left-0 right-0 z-40 bg-white dark:bg-gray-900 border-b border-gray-100 dark:border-gray-800"
        style={{ paddingTop: safeArea.top }}
      >
        <div className="relative max-w-lg mx-auto px-4 h-9 flex items-center justify-between">
          <button onClick={handleGoBack} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 dark:text-gray-300">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
          </button>
          <h1 className="text-base font-semibold text-gray-800 dark:text-white">修改审批</h1>
          <button onClick={() => void load()} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 dark:text-gray-300" title="刷新">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
          </button>
        </div>
      </header>

      <div className="max-w-lg mx-auto px-4 py-4" style={{ paddingBottom: safeArea.bottom + 24 }}>
        {!isAdmin ? (
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm p-6 text-center text-sm text-gray-500 dark:text-gray-400">
            请在「我的 → 电脑服务账号」登录管理员账号后查看待审修改。
          </div>
        ) : !service ? (
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm p-6 text-center text-sm text-gray-500 dark:text-gray-400">
            请先在设置中选择一个电脑服务来源。
          </div>
        ) : (
          <>
            {error && (
              <div className="mb-3 rounded-xl bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-600 dark:text-red-300">{error}</div>
            )}
            {message && (
              <div className="mb-3 rounded-xl bg-teal-50 dark:bg-teal-950/40 px-3 py-2 text-xs text-teal-700 dark:text-teal-300">{message}</div>
            )}
            {items.length === 0 ? (
              <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm p-8 text-center">
                <p className="text-sm text-gray-500 dark:text-gray-400">暂无待审核的修改</p>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  共 {items.length} 项待审。展开后可逐条勾选通过，未勾选的会被驳回。
                </p>
                {items.map((item) => {
                  const open = item.id === activeId;
                  const itemKeys = Object.keys(item.changes).sort();
                  return (
                    <div key={item.id} className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm border border-gray-100 dark:border-gray-700 overflow-hidden">
                      <button onClick={() => setActiveId(open ? '' : item.id)} className="w-full text-left px-4 py-3 flex items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-semibold text-gray-800 dark:text-gray-100 truncate">{item.relative}</div>
                          <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                            {item.accountName || '未登录用户'} · {itemKeys.length} 项 · {formatTime(item.createdAt)}
                          </div>
                        </div>
                        <span className="text-xs text-blue-600 dark:text-blue-400 shrink-0">{open ? '收起' : '查看'}</span>
                      </button>
                      {open && (
                        <div className="border-t border-gray-100 dark:border-gray-700 px-4 py-3">
                          <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
                            基于共享版本 r{item.targetRevision}（当前 r{item.revision}）
                            {item.revision !== item.targetRevision && '，期间已有他人改动'}
                          </p>
                          <div className="space-y-2">
                            {itemKeys.map((key) => (
                              <label key={key} className="flex gap-2 items-start">
                                <input
                                  type="checkbox"
                                  className="mt-1"
                                  checked={checked.has(key)}
                                  onChange={(e) => toggle(key, e.target.checked)}
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="text-[11px] font-mono text-gray-400 dark:text-gray-500 truncate">{key}</div>
                                  <div className="text-sm text-gray-800 dark:text-gray-100 break-words">{preview(item.changes[key])}</div>
                                  <div className="text-xs text-gray-400 dark:text-gray-500 break-words">原：{preview(item.current?.[key])}</div>
                                </div>
                              </label>
                            ))}
                          </div>
                          <div className="flex flex-wrap gap-2 mt-3">
                            <button
                              disabled={busy || checked.size === 0}
                              onClick={() => void decide([...checked])}
                              className="px-3 py-2 rounded-lg text-sm bg-blue-500 text-white disabled:opacity-50"
                            >
                              通过所选（{checked.size}）
                            </button>
                            <button
                              disabled={busy}
                              onClick={() => void decide([])}
                              className="px-3 py-2 rounded-lg text-sm border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 disabled:opacity-50"
                            >
                              全部驳回
                            </button>
                            <button
                              disabled={busy}
                              onClick={() => navigate('/duty')}
                              className="px-3 py-2 rounded-lg text-sm border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 disabled:opacity-50"
                            >
                              去值班表修改
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};

export default DutyApprovals;
