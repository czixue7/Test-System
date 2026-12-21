import SettingsSelect from '../components/SettingsSelect';
import '../components/DataSourceSettings.css';
import { cachedDraft, draftEvent, draftTarget, fetchDraft, storeDraft, syncDraft, type RuleDraft } from '../utils/dutyRuleSync';
import { formatAssigneeList, parseAssigneeList } from '../utils/dutyRules';
import { ZoneLists, TagLibrary, ShiftTags } from "../components/DutyZoneControls";
import DutyPatrolPreview from '../components/DutyPatrolPreview';
import { inferDutyRules, recognitionSummary } from '../utils/dutyRuleInference';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import DutyNavigation from '../components/DutyNavigation';
import { useBackNavigation } from '../hooks/useBackNavigation';
import { useSafeArea } from '../hooks/useSafeArea';
import { useDataSourceStore } from '../store/dataSourceStore';
import { useDutyScheduleStore } from '../store/dutyScheduleStore';
import { sourceRequest } from '../utils/dataSourceRequest';
import { sharedDutyReference, dutyWithSharedAnnotations } from '../utils/sharedDutyAnnotations';
import {
  syncPatrolReferences, newDutyRuleId, normalizeDutyRules, validateDraft,
  type DutyRuleTag, type DutyRuleZone, type DutyRules,
} from '../utils/dutyRules';
const ruleViews = { zones: '添加标签', white: '白班标签', night: '夜班标签', drills: '演练', roster: '班组名单', rotation: '循环顺序', preview: '值班表预览' };
const pageSize = 6;
const splitList = (value: string) => value ? value.split(/[,，、]/).map(item => item.trim()) : [];
const joinList = (list?: string[]) => (list ?? []).join('、');

const inputClass = 'w-full rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-sm text-gray-800 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100';
const smallButton = 'rounded-lg px-2 py-1 text-xs font-medium';

/** 值班规则管理：只读写排班表旁的规则文件，展示仍由值班表页面负责。 */
const DutyRulesPage: React.FC = () => {
  const handleGoBack = useBackNavigation('/duty');
  const safeArea = useSafeArea();
  const { url, account } = useDataSourceStore();
  const duties = useDutyScheduleStore(state => state.duties);
  const isAdmin = account?.role === 'admin';

  // 只列出发布到电脑服务的排班表：规则必须和排班表放在一起，本地排班表没有侧车位置。
  const published = useMemo(() => duties.filter(duty => sharedDutyReference(duty.sourceFilename)?.base === (account?.base ?? url)), [duties, account?.base, url]);
  const [activeId, setActiveId] = useState(() => localStorage.getItem('current-duty-id') ?? '');
  const duty = published.find(item => item.id === activeId) ?? published[0];
  const previewDuty = useMemo(() => duty && dutyWithSharedAnnotations(duty), [duty]);
  const target = draftTarget(duty?.sourceFilename);
  const [pending, setPending] = useState(false);
  const [conflict, setConflict] = useState(false);
  const generation = React.useRef(0);
  const [rules, setRules] = useState<DutyRules>();
  const [publishedRevision, setPublished] = useState(0);
  const [revision, setRevision] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const [view, setView] = useState('zones');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const matches = useMemo(() => (rules?.drills ?? []).map((drill,index) => ({drill,index}))
    .filter(({drill}) => [drill.name, drill.week, drill.scene, drill.major].join(' ').toLowerCase().includes(query.trim().toLowerCase())),
    [rules?.drills, query]);
  const pageCount = Math.max(1, Math.ceil(matches.length / pageSize));
  const currentPage = Math.min(page, pageCount - 1);

  const recognize = () => {
    if (!duty) return;
    const draft = inferDutyRules({
      ...duty, roles: duty.sourceRoles ?? duty.roles, drills: duty.sourceDrills ?? duty.drills,
    });
    setRules(syncPatrolReferences(draft));
    setMessage(recognitionSummary(draft));
    setDirty(true);
    setError('');
  };

  const updateStatus = (draft?: RuleDraft) => {
    setRevision(draft?.revision ?? 0);
    setPublished(draft?.publishedRevision ?? 0);
    setPending(!!draft?.pending);
    setConflict(!!draft?.conflict);
  };

  const load = useCallback(async (replace = false) => {
    const id = ++generation.current;
    setError('');
    setMessage('');
    if (!replace) { setRules(undefined); updateStatus(); setDirty(false); }
    if (!target) { setBusy(false); return; }
    setBusy(true);
    const restore = (draft?: RuleDraft) => {
      updateStatus(draft);
      setDirty(false);
      if (!draft || (!draft.revision && !Object.keys(draft.rules ?? {}).length)) recognize();
      else setRules(syncPatrolReferences(normalizeDutyRules(draft.rules)));
    };
    try {
      const local = cachedDraft(target.key);
      if (local?.pending && !replace) {
        restore(local);
        void syncDraft(target).catch(() => {});
        return;
      }
      if (!navigator.onLine) throw new Error('当前离线');
      const remote = await fetchDraft(target);
      if (id !== generation.current) return;
      restore(remote);
      try { storeDraft(target.key, remote); }
      catch { setError('本机空间不足，无法缓存规则'); }
    } catch (e) {
      if (id !== generation.current) return;
      if (!replace) restore(cachedDraft(target.key));
      setError(String(e) + '。可在本地编辑并保存，连接后自动同步草稿。');
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }, [target?.key, target?.options.token, account?.token, duty?.id]);

  useEffect(() => {
    const refresh = (event: Event) => {
      const { key, error } = (event as CustomEvent).detail;
      if (!target || target.key !== key) return;
      const draft = cachedDraft(key);
      if (!draft) return;
      updateStatus(draft);
      setError(error ?? '');
      setMessage(draft.pending ? '' : '草稿已同步，尚未发布');
    };
    window.addEventListener(draftEvent, refresh);
    void load();
    return () => {
      generation.current++;
      window.removeEventListener(draftEvent, refresh);
    };
  }, [load]);

  const resolveConflict = async () => {
    if (!target || !rules || busy || validateDraft(rules)) return;
    const id = generation.current;
    setBusy(true);
    try {
      const remote = await fetchDraft(target);
      if (id !== generation.current || !window.confirm('用本地内容替换服务器草稿 r' + remote.revision + '？不会自动发布。')) return;
      const draft = { rules, revision: remote.revision, publishedRevision: remote.publishedRevision, pending: true };
      storeDraft(target.key, draft);
      updateStatus(draft);
      setDirty(false);
      void syncDraft(target).catch(() => {});
    } catch (e) {
      if (id === generation.current) setError(String(e));
    } finally {
      if (id === generation.current) setBusy(false);
    }
  };

  const save = async (publish = false) => {
    if (!target || !rules || busy) return;
    const invalid = validateDraft(rules);
    if (invalid) { setError(invalid); return; }
    if (publish && (dirty || pending || !revision || !window.confirm('发布已保存的草稿？客户端将获取新的巡检分配规则。'))) return;
    const id = generation.current;
    setError('');
    setMessage('');
    try {
      if (!publish) {
        const draft = { rules, revision, publishedRevision, pending: true, conflict };
        storeDraft(target.key, draft);
        updateStatus(draft);
        setDirty(false);
        void syncDraft(target).catch(() => {});
        return;
      }
      setBusy(true);
      const { status, data } = await sourceRequest<{revision: number}>(target.path, {
        ...target.options, method: 'POST', data: { expectedRevision: revision },
      });
      if (id !== generation.current) return;
      if (status !== 200 || data?.revision !== revision) throw new Error('草稿版本已变化，请重新载入确认后发布');
      setPublished(revision);
      setMessage('已发布 r' + revision);
      storeDraft(target.key, { rules, revision, publishedRevision: revision });
    } catch (e) {
      if (id === generation.current) setError(String(e));
    } finally {
      if (id === generation.current) setBusy(false);
    }
  };

  const patch = (change: (current: DutyRules) => DutyRules) => {
    setRules(current => (current ? syncPatrolReferences(change(current), current) : current));
    setDirty(true);
    setMessage('');
  };



  const addZone = (parentId?: string, label?: string) => patch(current => ({
    ...current,
    zones: [...current.zones, { id: newDutyRuleId(), name: label ?? (parentId ? '子区域' : '新区域'), parentId, weight: 1 }],
  }));
  const updateZone = (id: string, change: Partial<DutyRuleZone>) => patch(current => ({
    ...current,
    zones: current.zones.map(zone => (zone.id === id ? { ...zone, ...change } : zone)),
  }));
  const removeZone = (id: string) => patch(current => {
    const removed = new Set([id]);
    for (let changed = true; changed;) {
      changed = false;
      for (const zone of current.zones) {
        if (!removed.has(zone.id) && zone.parentId && removed.has(zone.parentId)) {
          removed.add(zone.id);
          changed = true;
        }
      }
    }
    const clear = (tag: DutyRuleTag) => (tag.zoneId && removed.has(tag.zoneId) ? { ...tag, zoneId: undefined } : tag);
    return {
      ...current,
      zones: current.zones.filter(zone => !removed.has(zone.id)),
      shifts: { white: current.shifts.white.map(clear), night: current.shifts.night.map(clear) },
    };
  });


  return (
    <div className="h-[100dvh] flex flex-col overflow-hidden bg-gray-50 text-sm text-gray-800 dark:bg-gray-900 dark:text-gray-100" style={{ paddingTop: safeArea.top + 36, paddingBottom: safeArea.bottom + 56 }}>
      <header className="fixed top-0 left-0 right-0 z-40 bg-white dark:bg-gray-900 border-b border-gray-100 dark:border-gray-800" style={{ paddingTop: safeArea.top }}>
        <div className="relative max-w-6xl mx-auto px-4 h-9 flex items-center justify-between">
          <button onClick={handleGoBack} aria-label="返回" className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 dark:text-gray-300">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
          </button>
          <h1 className="text-base font-semibold text-gray-800 dark:text-white">值班规则</h1>
          <button onClick={() => void save()} disabled={!isAdmin || !target || busy || !dirty || !rules}
            className="rounded-lg px-3 py-1 text-sm font-medium text-teal-700 dark:text-teal-300 disabled:opacity-40">
            保存草稿
          </button>
          <button disabled={!isAdmin || !target || busy || dirty || pending || !rules || !revision || revision === publishedRevision}
            className="text-sm text-teal-600 disabled:opacity-40" onClick={() => void save(true)}>发布</button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-2 w-full max-w-6xl mx-auto px-3 py-2">
        {!isAdmin ? (
          <div className="rounded-2xl bg-white p-6 text-center text-sm text-gray-500 shadow-sm dark:bg-gray-800 dark:text-gray-400">
            请在「我的 → 电脑服务账号」登录管理员账号后编辑值班规则。
          </div>
        ) : published.length === 0 ? (
          <div className="rounded-2xl bg-white p-6 text-center text-sm text-gray-500 shadow-sm dark:bg-gray-800 dark:text-gray-400">
            当前没有来自电脑服务的值班表，规则需要与发布排班表一起保存。
          </div>

        ) : (
          <>
            {!target && <p role="alert">请启用这张表对应的电脑服务，或选择另一张排班表。</p>}
            {pending && <p role="status" className="text-xs text-amber-600 dark:text-amber-300">
              {conflict ? '服务器草稿已变化，本地修改已保留。重新载入会放弃本地修改。' : '已保存到本机，连接后自动同步草稿。'}
              {conflict && <button disabled={busy || dirty} className="ml-2 underline disabled:opacity-40" onClick={() => void resolveConflict()}>使用本地草稿</button>}
              {!conflict && target && <button className="ml-2 underline" onClick={() => void syncDraft(target).catch(() => {})}>立即同步</button>}
            </p>}
            {error && <div role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-950/40 dark:text-red-300">{error}</div>}
            {message && <div className="rounded-xl bg-teal-50 px-3 py-2 text-xs text-teal-700 dark:bg-teal-950/40 dark:text-teal-300">{message}</div>}
            <div className="flex flex-wrap items-center gap-2 rounded-xl bg-white p-2 dark:bg-gray-800">
              <div className="data-settings min-w-0 w-full sm:flex-1 [&_.ds-select-label]:sr-only">
                <SettingsSelect label="排班表" value={duty?.id ?? ''} disabled={busy}
                  options={published.map(item => ({ value: item.id, label: item.name }))}
                  onChange={id => {
                    if (id === duty?.id || (dirty && !window.confirm('当前规则尚未保存，确定切换吗？'))) return;
                    setQuery(''); setPage(0); setActiveId(id);
                    localStorage.setItem('current-duty-id', id);
                  }} />
              </div>
              <button type="button" className="text-xs text-teal-700 dark:text-teal-300" disabled={busy}
                onClick={() => { if ((!dirty && !pending) || window.confirm('放弃未保存及待同步的本地修改，重新载入服务器草稿？')) void load(true); }}>重新载入</button>
              <button type="button" className="text-xs text-teal-700 dark:text-teal-300" disabled={busy || !rules}
                onClick={() => {
                  if (window.confirm('从本机已下载的排班表重新识别？将替换当前草稿，保存前不会覆盖已存规则。')) recognize();
                }}>从底表识别</button>
              <span className="ml-auto text-xs text-gray-500 dark:text-gray-400">{dirty ? '未保存' : pending ? '待同步' : (revision === publishedRevision ? '已发布' : '草稿') + ' r' + revision}</span>
            </div>

            {rules && !busy && (
              <>
                <div className="grid grid-cols-4 sm:grid-cols-7 gap-1" role="group" aria-label="规则分类">
                  {Object.entries(ruleViews).map(([key,label]) => <button type="button" key={key}
                    aria-pressed={view === key} onClick={() => setView(key)}
                    className={`rounded-lg py-2 text-xs font-medium ${key === 'preview' ? 'col-span-2 sm:col-span-1' : ''} ${view === key ? 'bg-teal-700 text-white' : 'bg-white text-gray-600 dark:bg-gray-800 dark:text-gray-200'}`}>{label}</button>)}
                </div>
                <div key={view} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                {view === 'preview' && previewDuty && <DutyPatrolPreview key={previewDuty.id} rules={rules} schedule={previewDuty} expanded />}
                {view === 'zones' && <section className="rounded-xl bg-white p-2 shadow-sm dark:bg-gray-800">
                  <TagLibrary rules={rules} patch={patch} addZone={addZone} />
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-1 border-t border-gray-200 pt-2 dark:border-gray-700">
                    <h2 className="text-sm font-semibold">巡检区域</h2>
                    <span className="text-xs text-gray-500 dark:text-gray-400">仅末级设置权重，上级自动汇总</span>
                  </div>
                <ZoneLists rules={rules} patch={patch} addZone={addZone}
                  updateZone={updateZone} removeZone={removeZone} />
                </section>}

                {(['white', 'night'] as const).map(shift => view === shift && (
                  <section key={shift} className="rounded-xl bg-white p-2 shadow-sm dark:bg-gray-800">
                    <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-100">{shift === 'white' ? '白班标签' : '夜班标签'}</h2>
                    <ShiftTags side={shift} rules={rules} patch={patch} />
                  </section>
                ))}

                {view === 'drills' && <section className="rounded-xl bg-white p-2 shadow-sm dark:bg-gray-800">
                  <div className="flex flex-wrap items-center gap-2">
                    <input type="search" aria-label="搜索演练" placeholder="名称、周次、场景或专业" value={query}
                      className={inputClass + ' min-w-0 flex-1'} onChange={e => { setQuery(e.target.value); setPage(0); }} />
                    <button type="button" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>上一页</button>
                    <span>{currentPage + 1}/{pageCount}</span>
                    <button type="button" disabled={currentPage + 1 >= pageCount} onClick={() => setPage(currentPage + 1)}>下一页</button>
                  </div>
                  <div className="mt-3 space-y-2">
                    {!matches.length && <p>没有匹配的演练</p>}
                    {matches.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map(({drill, index}) => (
                      <div key={index} className="rounded-xl border border-gray-100 p-2 dark:border-gray-700">
                        <input value={drill.name} aria-label="演练名称" className={inputClass}
                          onChange={(e) => patch(current => ({ ...current, drills: current.drills.map((item, i) => i === index ? { ...item, name: e.target.value } : item) }))} />
                        <div className="mt-2 flex items-center gap-2">
                          <input type="number" min={1} max={53} value={drill.week ?? ''} placeholder="周次" aria-label="周次"
                            className={`${inputClass} w-20 shrink-0`}
                            onChange={(e) => patch(current => ({ ...current, drills: current.drills.map((item, i) => i === index ? { ...item, week: e.target.value === '' ? undefined : Number(e.target.value) } : item) }))} />
                          <input value={drill.scene ?? ''} placeholder="场景" aria-label="场景" className={inputClass}
                            onChange={(e) => patch(current => ({ ...current, drills: current.drills.map((item, i) => i === index ? { ...item, scene: e.target.value || undefined } : item) }))} />
                          <input value={drill.major ?? ''} placeholder="专业" aria-label="专业" className={inputClass}
                            onChange={(e) => patch(current => ({ ...current, drills: current.drills.map((item, i) => i === index ? { ...item, major: e.target.value || undefined } : item) }))} />
                          <button type="button" onClick={() => patch(current => ({ ...current, drills: current.drills.filter((_, i) => i !== index) }))}
                            className={`${smallButton} shrink-0 bg-rose-500/10 text-rose-700 dark:text-rose-300`}>删除</button>
                        </div>
                      </div>
                    ))}
                  </div>
                  <button type="button" onClick={() => {
                    setPage(Math.floor(rules.drills.length / pageSize));
                    setQuery('');
                    patch(current => ({ ...current, drills: [...current.drills, { name: '新演练' }] }));
                  }}
                    className={`${smallButton} mt-3 bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200`}>添加演练</button>
                </section>}

                {view === 'roster' && <section className="rounded-xl bg-white p-2 shadow-sm dark:bg-gray-800">
                  <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-100">班组名单</h2>
                  <div className="mt-3 space-y-2">
                    {rules.roster.map((group, index) => (
                      <div key={index} className="flex items-center gap-2">
                        <input value={group.group} placeholder="班组" aria-label="班组" className={`${inputClass} w-20 shrink-0`}
                          onChange={(e) => patch(current => ({ ...current, roster: current.roster.map((item, i) => i === index ? { ...item, group: e.target.value } : item) }))} />
                        <input value={group.leader ?? ''} placeholder="值班长" aria-label="值班长" className={`${inputClass} w-24 shrink-0`}
                          onChange={(e) => patch(current => ({ ...current, roster: current.roster.map((item, i) => i === index ? { ...item, leader: e.target.value } : item) }))} />
                        <input value={joinList(group.members)} placeholder="人员，用顿号或逗号分隔" aria-label="人员" className={inputClass}
                          onChange={(e) => patch(current => ({ ...current, roster: current.roster.map((item, i) => i === index ? { ...item, members: splitList(e.target.value) } : item) }))} />
                        <button type="button" onClick={() => patch(current => ({ ...current, roster: current.roster.filter((_, i) => i !== index) }))}
                          className={`${smallButton} shrink-0 bg-rose-500/10 text-rose-700 dark:text-rose-300`}>删除</button>
                      </div>
                    ))}
                  </div>
                  <button type="button" onClick={() => patch(current => ({ ...current, roster: [...current.roster, { group: '', members: [] }] }))}
                    className={`${smallButton} mt-3 bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200`}>添加班组</button>
                </section>}

                {view === 'rotation' && <section className="rounded-xl bg-white p-2 shadow-sm dark:bg-gray-800">
                  <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-100">循环顺序</h2>
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">每项用顿号或逗号分隔，按从左到右的顺序轮换；起始日期用于推算从哪一项开始。单个标签按填写的名单顺序逐轮换人，巡检区域仍按权重分配。</p>
                  <div className="mt-3 space-y-2">
                    <label className="block text-xs text-gray-500 dark:text-gray-400">
                      起始日期
                      <input type="date" value={rules.rotation.anchorDate} className={`${inputClass} mt-1`}
                        onChange={(e) => patch(current => ({ ...current, rotation: { ...current.rotation, anchorDate: e.target.value } }))} />
                    </label>
                    {([
                      ['班组顺序', rules.rotation.groupOrder, (value: string[]) => ({ groupOrder: value })],
                      ['参与巡检分配的班组', rules.rotation.patrolGroups ?? [], (value: string[]) => ({ patrolGroups: value })],
                      ['白班标签顺序', rules.rotation.posts.white, (value: string[]) => ({ posts: { ...rules.rotation.posts, white: value } })],
                      ['夜班标签顺序', rules.rotation.posts.night, (value: string[]) => ({ posts: { ...rules.rotation.posts, night: value } })],
                    ] as const).map(([label, value, change]) => (
                      <label key={label} className="block text-xs text-gray-500 dark:text-gray-400">
                        {label}
                        <input value={joinList(value)} className={`${inputClass} mt-1`}
                          placeholder={label === '参与巡检分配的班组' ? '留空表示全部班组参与' : undefined}
                          onChange={(e) => patch(current => ({ ...current, rotation: { ...current.rotation, ...change(splitList(e.target.value)) } }))} />
                      </label>
                    ))}
                    {(['white', 'night'] as const).map(side => {
                      const order = rules.rotation.posts[side];
                      const rank = (name: string) => order.includes(name) ? order.indexOf(name) : Number.MAX_SAFE_INTEGER;
                      const tags = rules.shifts[side]
                        .filter(tag => tag.kind !== 'patrol')
                        .sort((a, b) => rank(a.name) - rank(b.name));
                      if (!tags.length) return null;
                      const sideLabel = side === 'white' ? '白班' : '夜班';
                      return (
                        <div key={side} className="space-y-2 border-t border-gray-100 pt-2 dark:border-gray-700">
                          <p className="text-xs text-gray-500 dark:text-gray-400">{sideLabel}单个标签轮换名单</p>
                          {tags.map(tag => (
                            <label key={tag.id} className="block text-xs text-gray-500 dark:text-gray-400">
                              {sideLabel} · {tag.name} 名单
                              <input
                                value={formatAssigneeList(rules.rotation.assignees?.[side]?.[tag.name] ?? [])}
                                className={`${inputClass} mt-1`}
                                placeholder="按轮换顺序填写姓名；同一天多人用 / 分组，组内用顿号或逗号分隔"
                                aria-label={`${sideLabel}「${tag.name}」名单`}
                                onChange={(e) => patch(current => {
                                  const assignees = {
                                    white: { ...(current.rotation.assignees?.white ?? {}) },
                                    night: { ...(current.rotation.assignees?.night ?? {}) },
                                  };
                                  assignees[side] = { ...assignees[side], [tag.name]: parseAssigneeList(e.target.value) };
                                  return { ...current, rotation: { ...current.rotation, assignees } };
                                })}
                              />
                            </label>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                </section>}
                </div>
              </>
            )}
          </>
        )}
      </div>

      <DutyNavigation />
    </div>
  );
};

export default DutyRulesPage;
