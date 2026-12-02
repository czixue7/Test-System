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
  account: string;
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
  rejected: string[];
  pending: string[];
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

/** 同一个人（含未登录）的提交归到一张卡片里。 */
interface SubmitterGroup {
  key: string;
  name: string;
  items: ApprovalItem[];
  count: number;
  createdAt: number;
}

const DutyApprovals: React.FC = () => {
  const handleGoBack = useBackNavigation('/');
  const navigate = useNavigate();
  const safeArea = useSafeArea();
  const { sources, syncSourceId, account } = useDataSourceStore();
  // 优先用当前同步来源，没选定时退回第一个启用的电脑服务。
  const service = sources.find(
    (s) => s.id === syncSourceId && s.enabled && s.kind === 'service',
  ) ?? sources.find((s) => s.enabled && s.kind === 'service');
  const isAdmin = account?.role === 'admin';

  const [items, setItems] = useState<ApprovalItem[]>([]);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!service || !isAdmin) return;
    try {
      const { data } = await sourceRequest<{ items: ApprovalItem[] }>('api/v1/duty-approvals', {
        base: service.url,
        token: service.token,
      });
      setItems(Array.isArray(data?.items) ? data.items : []);
      setError('');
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

  const groups = useMemo<SubmitterGroup[]>(() => {
    const map = new Map<string, SubmitterGroup>();
    for (const item of items) {
      const key = item.account || 'anonymous';
      const group = map.get(key);
      if (group) {
        group.items.push(item);
        group.count += Object.keys(item.changes).length;
        group.createdAt = Math.max(group.createdAt, item.createdAt);
      } else {
        map.set(key, {
          key,
          name: item.accountName || '未登录用户',
          items: [item],
          count: Object.keys(item.changes).length,
          createdAt: item.createdAt,
        });
      }
    }
    return [...map.values()].sort((a, b) => b.createdAt - a.createdAt);
  }, [items]);

  /** approve / reject 都为空时该条留在队列里，等待管理员稍后处理。 */
  const decide = async (approvalId: string, approve: string[], reject: string[]) => {
    if (!service) return;
    setBusy(approvalId);
    setError('');
    setMessage('');
    try {
      const { data } = await sourceRequest<DecideResult>(
        `api/v1/duty-approvals/${encodeURIComponent(approvalId)}/decide`,
        { base: service.url, token: service.token, method: 'POST', data: { approve, reject } },
      );
      const parts = [
        data.applied.length ? `通过 ${data.applied.length} 条` : '',
        data.rejected.length ? `驳回 ${data.rejected.length} 条` : '',
      ].filter(Boolean);
      setMessage(`${parts.join('，')}，共享版本更新为 r${data.revision}`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };

  const decideGroup = async (group: SubmitterGroup, approve: boolean) => {
    for (const item of group.items) {
      const keys = Object.keys(item.changes);
      await decide(item.id, approve ? keys : [], approve ? [] : keys);
    }
  };

  const total = items.reduce((sum, item) => sum + Object.keys(item.changes).length, 0);

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900" style={{ paddingTop: safeArea.top + 36, paddingBottom: safeArea.bottom + 70 }}>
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

      <div className="max-w-lg mx-auto px-4 py-4">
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
            {groups.length === 0 ? (
              <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm p-8 text-center">
                <p className="text-sm text-gray-500 dark:text-gray-400">暂无待审核的修改</p>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {groups.length} 人提交，共 {total} 项修改。可逐条处理，也可整人通过或整人驳回。
                </p>
                {groups.map((group) => {
                  const groupBusy = group.items.some((item) => busy === item.id);
                  return (
                    <div key={group.key} className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm border border-gray-100 dark:border-gray-700 overflow-hidden">
                      <div className="flex items-center gap-2 px-4 py-3 bg-gray-50 dark:bg-gray-800/80 border-b border-gray-100 dark:border-gray-700">
                        <div className="w-8 h-8 rounded-full bg-teal-500/15 text-teal-600 dark:text-teal-400 flex items-center justify-center text-sm font-semibold shrink-0">
                          {group.name.slice(0, 1)}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-semibold text-gray-800 dark:text-gray-100 truncate">{group.name}</div>
                          <div className="text-xs text-gray-500 dark:text-gray-400">
                            {group.items.length} 份提交 · {group.count} 项 · {formatTime(group.createdAt)}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            disabled={!!busy}
                            onClick={() => void decideGroup(group, true)}
                            className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-teal-500 text-white disabled:opacity-40"
                          >
                            全部通过
                          </button>
                          <button
                            disabled={!!busy}
                            onClick={() => void decideGroup(group, false)}
                            className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 disabled:opacity-40"
                          >
                            全部驳回
                          </button>
                        </div>
                      </div>
                      <div className="divide-y divide-gray-100 dark:divide-gray-700">
                        {group.items.map((item) => {
                          const itemKeys = Object.keys(item.changes).sort();
                          return (
                            <div key={item.id} className="px-4 py-3">
                              <div className="flex items-center gap-2 mb-2">
                                <div className="min-w-0 flex-1">
                                  <div className="text-xs font-medium text-gray-700 dark:text-gray-200 truncate">{item.relative}</div>
                                  <div className="text-[11px] text-gray-400 dark:text-gray-500 mt-0.5">
                                    基于 r{item.targetRevision}（当前 r{item.revision}）
                                    {item.revision !== item.targetRevision && '，期间已有他人改动'}
                                  </div>
                                </div>
                                <button
                                  disabled={!!busy}
                                  onClick={() => void decide(item.id, itemKeys, [])}
                                  className="px-2 py-1 rounded-md text-[11px] font-medium bg-teal-500/10 text-teal-700 dark:text-teal-300 disabled:opacity-40"
                                >
                                  整份通过
                                </button>
                                <button
                                  disabled={!!busy}
                                  onClick={() => void decide(item.id, [], itemKeys)}
                                  className="px-2 py-1 rounded-md text-[11px] font-medium bg-rose-500/10 text-rose-600 dark:text-rose-300 disabled:opacity-40"
                                >
                                  整份驳回
                                </button>
                              </div>
                              <div className={groupBusy ? 'space-y-2 opacity-60' : 'space-y-2'}>
                                {itemKeys.map((key) => (
                                  <div key={key} className="rounded-xl border border-gray-100 dark:border-gray-700 px-3 py-2">
                                    <div className="text-[11px] font-mono text-gray-400 dark:text-gray-500 truncate">{key}</div>
                                    <div className="text-sm text-gray-800 dark:text-gray-100 break-words mt-0.5">
                                      {preview(item.changes[key])}
                                    </div>
                                    <div className="text-xs text-gray-400 dark:text-gray-500 break-words">
                                      原：{preview(item.current?.[key])}
                                    </div>
                                    <div className="flex items-center gap-2 mt-1.5">
                                      <button
                                        disabled={!!busy}
                                        onClick={() => void decide(item.id, [key], [])}
                                        className="px-2 py-1 rounded-md text-[11px] font-medium bg-teal-500 text-white disabled:opacity-40"
                                      >
                                        通过
                                      </button>
                                      <button
                                        disabled={!!busy}
                                        onClick={() => void decide(item.id, [], [key])}
                                        className="px-2 py-1 rounded-md text-[11px] font-medium border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 disabled:opacity-40"
                                      >
                                        拒绝
                                      </button>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      {/* 底部导航：与其它页面保持一致，审批 tab 高亮 */}
      <nav className="fixed bottom-0 left-0 right-0 bg-white border-t border-gray-200 shadow-lg dark:bg-gray-800 dark:border-gray-700" style={{ paddingBottom: safeArea.bottom }}>
        <div className="max-w-lg mx-auto flex justify-around py-0.5">
          <button onClick={() => navigate('/')} className="flex flex-col items-center py-1 px-4 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" /></svg>
            <span className="text-xs mt-0.5">首页</span>
          </button>
          <button onClick={() => navigate('/duty')} className="flex flex-col items-center py-1 px-4 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
            <span className="text-xs mt-0.5">值班表</span>
          </button>
          {isAdmin && (
            <button className="flex flex-col items-center py-1 px-4 text-blue-600 dark:text-blue-400">
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
              <span className="text-xs mt-0.5 font-medium">审批</span>
            </button>
          )}
          <button onClick={() => navigate('/placeholder')} className="flex flex-col items-center py-1 px-4 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z" /></svg>
            <span className="text-xs mt-0.5">知识库</span>
          </button>
          <button onClick={() => navigate('/profile')} className="flex flex-col items-center py-1 px-4 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" /></svg>
            <span className="text-xs mt-0.5">我的</span>
          </button>
        </div>
      </nav>
    </div>
  );
};

export default DutyApprovals;
