import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useBackNavigation } from '../hooks/useBackNavigation';
import { useSafeArea } from '../hooks/useSafeArea';
import { useDataSourceStore } from '../store/dataSourceStore';
import { sourceRequest } from '../utils/dataSourceRequest';
import { loadDutyApprovalOriginal } from '../utils/dutyApprovalOriginal';
import { annotationLines, approvalDifferences, hasApprovalEffect } from '../utils/dutyApprovalComparison';
import { applyRoleOperation, sharedDutyReference } from '../utils/sharedDutyAnnotations';
import { useDutyScheduleStore } from '../store/dutyScheduleStore';
import { recordDutyLogs, useDutyLogStore } from '../store/dutyLogStore';
import type { DutyAnnotation } from '../types';

/** 服务台返回的待审修改：changes 为提交值，current 为共享版本当前值。 */
interface ApprovalItem {
  id: string;
  batchId: string;
  account: string;
  accountName: string;
  anonymousSubmitter?: string | null;
  resourceId: string;
  relative: string;
  revision: number;
  targetRevision: number;
  createdAt: number;
  changes: Record<string, DutyAnnotation>;
  before?: Record<string, DutyAnnotation>;
  current: Record<string, DutyAnnotation>;
  effectiveOnly?: boolean;
}

interface DecideResult {
  revision: number;
  applied: string[];
  rejected: string[];
  pending: string[];
  error?: string;
}

const formatTime = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString('zh-CN', { hour12: false });

function approvalTitle(key: string) {
  const [type, date, group, shift] = key.split('/');
  const labels = [date];
  if (type !== 'shift') labels.push(group ? `${group} 班` : '长白班');
  if (type === 'role') labels.push(shift === 'night' ? '夜班' : '白班');
  labels.push(type === 'role' ? '岗位分工' : type === 'drill' ? '演练安排' : '班次安排');
  return labels.join(' · ');
}

async function hideUnchangedApprovals(items: ApprovalItem[], service: { url: string; token: string }) {
  const visible = await Promise.all(items.map(async item => {
    const keys = Object.keys(item.changes);
    const missing = keys.filter(key => item.current?.[key] == null);
    const current = Object.fromEntries(Object.entries(item.current ?? {}).filter(([, value]) => value !== null));
    if (missing.length && item.resourceId) {
      const originals = await new Promise<Record<string, DutyAnnotation>>(resolve => {
        const timer = setTimeout(() => resolve({}), 4000);
        void loadDutyApprovalOriginal(service, item.resourceId, item.relative, missing)
          .then(resolve, () => resolve({})).finally(() => clearTimeout(timer));
      });
      Object.assign(current, originals);
    }
    const changes = Object.fromEntries(keys.filter(key => hasApprovalEffect(key, current[key], item.changes[key], item.before?.[key]))
      .map(key => [key, item.changes[key]]));
    return { ...item, changes, current };
  }));
  return visible.filter(item => Object.keys(item.changes).length);
}

// 先突出每行的变更方向，再标注岗位或字段。沿用现有灰色和青色，在窄屏上允许长内容换行。
function ApprovalComparison({ item, changeKey, originals, loading }: {
  item: ApprovalItem;
  changeKey: string;
  originals: Record<string, DutyAnnotation>;
  loading: boolean;
}) {
  const before = item.before?.[changeKey];
  const current = item.current?.[changeKey];
  const original = before !== undefined ? before : current !== undefined ? current : originals[changeKey];
  const changes = approvalDifferences(annotationLines(original), annotationLines(item.changes[changeKey]));
  const status = original === undefined
    ? (loading ? '正在读取原内容…' : '无法读取原内容，暂时无法对照')
    : '';
  if (!status && changes.length === 0) return null;
  return (
    <>
      <h3 className="mb-2 text-sm font-semibold text-gray-800 dark:text-gray-100">{approvalTitle(changeKey)}</h3>
      {status ? (
        <p className="text-sm text-gray-600 dark:text-gray-300">{status}</p>
      ) : (
        <ul className="divide-y divide-gray-200 rounded-lg bg-gray-50 px-3 dark:divide-gray-700 dark:bg-gray-900/60">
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
      )}
    </>
  );
}

function ApprovalChevron({ open }: { open: boolean }) {
  return (
    <svg aria-hidden="true" className={`h-5 w-5 shrink-0 text-gray-500 dark:text-gray-300 ${open ? 'rotate-180' : ''}`}
      fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" d="m6 9 6 6 6-6" />
    </svg>
  );
}

function ApprovalActions({ whole = false, disabled, pending, onDecide }: {
  whole?: boolean;
  disabled: boolean;
  pending: boolean;
  onDecide: (approve: boolean) => void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1.5" aria-busy={pending}>
      <button type="button" disabled={disabled} onClick={() => onDecide(true)}
        className="whitespace-nowrap rounded-lg bg-teal-500/10 px-2 py-2 text-xs font-medium text-teal-700 dark:text-teal-300 disabled:opacity-40">
        {whole ? '整份通过' : '通过'}
      </button>
      <button type="button" disabled={disabled} onClick={() => onDecide(false)}
        className="whitespace-nowrap rounded-lg bg-rose-500/10 px-2 py-2 text-xs font-medium text-rose-700 dark:text-rose-300 disabled:opacity-40">
        {whole ? '整份驳回' : '驳回'}
      </button>
    </div>
  );
}

function ApprovalBatch({ item, service, busy, onDecide }: {
  item: ApprovalItem;
  service: { url: string; token: string };
  busy: string;
  onDecide: (item: ApprovalItem, approve: boolean) => void;
}) {
  const { id, relative, resourceId, revision } = item;
  const { url, token } = service;
  const keys = Object.keys(item.changes).sort();
  const [open, setOpen] = useState(false);
  const panelId = `approval-submission-${id}`;
  const missingKeyList = keys.filter(key => item.before?.[key] === undefined && item.current?.[key] === undefined).join('\n');
  const [loaded, setLoaded] = useState<{ request: string; originals: Record<string, DutyAnnotation> }>();
  const request = JSON.stringify([url, token, resourceId, relative, revision, missingKeyList]);
  useEffect(() => {
    if (!open || !missingKeyList || !resourceId) return;
    let active = true;
    void loadDutyApprovalOriginal({ url, token }, resourceId, relative, missingKeyList.split('\n'))
      .then(originals => { if (active) setLoaded({ request, originals }); })
      .catch(() => { if (active) setLoaded({ request, originals: {} }); });
    return () => { active = false; };
  }, [open, request, url, token, resourceId, relative, missingKeyList]);
  const originals = loaded?.request === request ? loaded.originals : {};
  const loading = Boolean(missingKeyList && resourceId && loaded?.request !== request);
  const visibleKeys = item.effectiveOnly ? keys
    : keys.filter(key => hasApprovalEffect(key, item.current?.[key] ?? originals[key], item.changes[key], item.before?.[key]));
  if (!visibleKeys.length) return null;
  return (
    <div>
      <div className="flex items-center gap-1.5 pr-3">
        <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-2 pl-4 pr-2 py-3 text-left hover:bg-gray-50 dark:hover:bg-gray-700/40 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-500">
          <span className="min-w-0 flex-1">
            <span className="block break-words text-sm font-medium text-gray-800 dark:text-gray-100">{relative}</span>
            <span className="block break-words text-xs text-gray-600 dark:text-gray-300">
              {visibleKeys.length} 项 · {formatTime(item.createdAt)} · 提交时 r{item.targetRevision} · 当前 r{revision}
            </span>
          </span>
          <ApprovalChevron open={open} />
        </button>
        <ApprovalActions disabled={!!busy} pending={busy === panelId} onDecide={approve => onDecide({
          ...item, changes: Object.fromEntries(visibleKeys.map(key => [key, item.changes[key]])),
        }, approve)} />
      </div>
      <div id={panelId} hidden={!open} className="px-4 pb-3">
        <div className="space-y-2">
          {open && visibleKeys.map(key => (
            <div key={key} className="rounded-xl border border-gray-100 dark:border-gray-700 px-3 py-2">
              <ApprovalComparison item={item} changeKey={key} originals={originals} loading={loading} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** 账号和匿名客户端分别归组。无法识别的旧提交归到一个独立分组。 */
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
  const deciding = useRef(false);
  const [decisionError, setDecisionError] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const loadGeneration = useRef(0);
  const scope = JSON.stringify([service?.url, service?.token, account?.token]);
  const currentScope = useRef(scope);
  currentScope.current = scope;

  const load = useCallback(async () => {
    if (!service || !isAdmin || scope !== currentScope.current) return;
    const generation = ++loadGeneration.current;
    try {
      const { data } = await sourceRequest<{ items: ApprovalItem[]; effectiveOnly?: boolean }>('api/v1/duty-approvals', {
        base: service.url,
        token: service.token,
        account: account?.token,
      });
      if (generation !== loadGeneration.current || scope !== currentScope.current) return;
      if (!Array.isArray(data?.items)) throw new Error('服务台返回的待审列表格式有误');
      const visible = data.effectiveOnly ? data.items.map(item => ({ ...item, effectiveOnly: true }))
        : await hideUnchangedApprovals(data.items, service);
      if (generation !== loadGeneration.current || scope !== currentScope.current) return;
      setItems(visible);
      setError('');
    } catch (e) {
      if (generation !== loadGeneration.current || scope !== currentScope.current) return;
      setItems([]);
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [scope, service?.url, service?.token, account?.token, isAdmin]);

  useEffect(() => {
    setItems([]);
    setExpanded({});
    setDecisionError('');
    setMessage('');
    void load();
    const refresh = () => {
      if (document.visibilityState === 'visible') void load();
    };
    const timer = setInterval(refresh, 15000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      loadGeneration.current++;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [load]);

  const groups = useMemo<SubmitterGroup[]>(() => {
    const map = new Map<string, SubmitterGroup>();
    for (const item of items) {
      const key = item.account ? `account-${item.account}`
        : item.anonymousSubmitter ? `anonymous-${item.anonymousSubmitter}` : 'anonymous-legacy';
      const group = map.get(key);
      if (group) {
        group.items.push(item);
        group.count += Object.keys(item.changes).length;
        group.createdAt = Math.max(group.createdAt, item.createdAt);
      } else {
        map.set(key, {
          key,
          name: item.account ? item.accountName || '已登录用户'
            : item.anonymousSubmitter ? `未登录客户端 · ${item.anonymousSubmitter.slice(-6)}` : '未登录提交（身份未知）',
          items: [item],
          count: Object.keys(item.changes).length,
          createdAt: item.createdAt,
        });
      }
    }
    return [...map.values()].sort((a, b) => b.createdAt - a.createdAt);
  }, [items]);

  const decide = async (target: Pick<SubmitterGroup, 'key' | 'name' | 'items'>, approve: boolean) => {
    if (!service || !isAdmin || deciding.current) return;
    deciding.current = true;
    setBusy(target.key);
    setDecisionError('');
    setMessage('');
    let processed = 0;
    let conflicts = 0;
    let conflictDetail = '';
    let failure = '';
    try {
      // 先处理旧提交，让同一项以最后一次提交为准。
      const ordered = [...target.items].sort((a, b) => a.createdAt - b.createdAt);
      for (const item of ordered) {
        if (scope !== currentScope.current) break;
        const keys = Object.keys(item.changes);
        const { status, data } = await sourceRequest<DecideResult>(
          `api/v1/duty-approvals/${encodeURIComponent(item.id)}/decide`,
          { base: service.url, token: service.token, account: account?.token, method: 'POST',
            data: { approve: approve ? keys : [], reject: approve ? [] : keys } },
        );
        if (status === 409) {
          conflicts++;
          conflictDetail = data?.error || '原内容已变化，请刷新后核对';
          continue;
        }
        const handledKeys = approve ? data.applied : data.rejected;
        processed += handledKeys.length;
        if (!handledKeys.length) continue;
        const duty = useDutyScheduleStore.getState().duties.find(entry => {
          const target = sharedDutyReference(entry.sourceFilename);
          if (!target) return false;
          const [resourceId, ...segments] = target.resource.split('/');
          return resourceId === item.resourceId && segments.map(decodeURIComponent).join('/') === item.relative;
        });
        const submitter = item.account ? (item.accountName || '已登录用户')
          : item.anonymousSubmitter ? `未登录客户端 · ${item.anonymousSubmitter.slice(-6)}` : '未登录提交';
        useDutyLogStore.getState().applyDecision(item.id, data.applied, data.rejected, Math.floor(Date.now() / 1000));
        recordDutyLogs({
          dutyId: duty?.id ?? item.resourceId,
          dutyName: duty?.name ?? item.relative,
          action: approve ? 'approve' : 'reject',
          actionLabel: approve ? '审批通过' : '审批驳回',
          detail: `${approve ? '通过' : '驳回'} ${submitter} 的 ${handledKeys.length} 项修改`,
          changes: handledKeys.map(key => ({ key, before: item.before?.[key], after: item.changes[key] })),
          status: approve ? 'approved' : 'rejected',
          shared: true,
          approvalId: item.id,
        });
      }
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    } finally {
      deciding.current = false;
      setBusy('');
      if (scope === currentScope.current) {
        if (processed) setMessage(`${target.name}，已${approve ? '通过' : '驳回'} ${processed} 项修改`);
        if (conflicts || failure) {
          setDecisionError([
            conflicts ? `${conflicts} 份提交有冲突，仍待审核。${conflictDetail}` : '',
            failure ? `有提交未确认处理结果。${failure}` : '',
          ].filter(Boolean).join(' '));
        }
        void load();
      }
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
          <button onClick={() => { setDecisionError(''); void load(); }} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 dark:text-gray-300" title="刷新">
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
            {decisionError && (
              <div role="alert" className="mb-3 rounded-xl bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-600 dark:text-red-300">{decisionError}</div>
            )}
            {message && (
              <div className="mb-3 rounded-xl bg-teal-50 dark:bg-teal-950/40 px-3 py-2 text-xs text-teal-700 dark:text-teal-300">{message}</div>
            )}
            {error && groups.length === 0 ? null : groups.length === 0 ? (
              <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm p-8 text-center">
                <p className="text-sm text-gray-500 dark:text-gray-400">暂无待审核的修改</p>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {items.length} 份提交，共 {total} 项修改。
                </p>
                {groups.map((group) => {
                  const open = expanded[group.key] === true;
                  const panelId = `approval-group-${group.key}`;
                  return (
                    <div key={group.key} className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm border border-gray-100 dark:border-gray-700 overflow-hidden">
                      <div className="flex items-center gap-1.5 pr-3">
                        <button type="button" aria-expanded={open} aria-controls={panelId}
                          onClick={() => setExpanded(value => ({ ...value, [group.key]: !value[group.key] }))}
                          className="flex min-w-0 flex-1 items-center gap-2 pl-4 pr-2 py-3 text-left hover:bg-gray-50 dark:hover:bg-gray-700/40 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-500">
                          <span aria-hidden="true" className="w-8 h-8 rounded-full bg-teal-500/15 text-teal-700 dark:text-teal-300 flex items-center justify-center text-sm font-semibold shrink-0">
                            {group.name.slice(0, 1)}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block break-words text-sm font-semibold text-gray-800 dark:text-gray-100">{group.name}</span>
                            <span className="block text-xs text-gray-600 dark:text-gray-300">
                              {group.items.length} 份提交 · {group.count} 项 · {formatTime(group.createdAt)}
                            </span>
                          </span>
                          <ApprovalChevron open={open} />
                        </button>
                        <ApprovalActions whole disabled={!!busy} pending={busy === group.key}
                          onDecide={approve => void decide(group, approve)} />
                      </div>
                      <div id={panelId} hidden={!open} className="divide-y divide-gray-100 dark:divide-gray-700 border-t border-gray-100 dark:border-gray-700">
                        {open && group.items.map(item => (
                          <ApprovalBatch key={item.id} item={item} service={service} busy={busy}
                            onDecide={(submission, approve) => void decide({
                              key: `approval-submission-${submission.id}`, name: submission.relative, items: [submission],
                            }, approve)} />
                        ))}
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
