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
  const { sources, account } = useDataSourceStore();
  const duties = useDutyScheduleStore(state => state.duties);
  const isAdmin = account?.role === 'admin';

  // 只列出发布到电脑服务的排班表：规则必须和排班表放在一起，本地排班表没有侧车位置。
  const published = useMemo(() => duties.filter(duty => sharedDutyReference(duty.sourceFilename)), [duties]);
  const [activeId, setActiveId] = useState(() => localStorage.getItem('current-duty-id') ?? '');
  const duty = published.find(item => item.id === activeId) ?? published[0];
  const previewDuty = useMemo(() => duty && dutyWithSharedAnnotations(duty), [duty]);
  const reference = sharedDutyReference(duty?.sourceFilename);
  // 规则必须写到这张排班表所属的服务，否则多来源时会读写到另一个服务的同名路径。
  const service = sources.find(s => s.enabled && s.kind === 'service' && s.url === reference?.base);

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

  const load = useCallback(async () => {
    if (!isAdmin || !service || !reference) { setRules(undefined); setMessage(''); return; }
    setBusy(true);
    try {
      const { status, data } = await sourceRequest<{ publishedRevision: number; revision: number; rules: Partial<DutyRules>; error?: string }>(
        `api/v1/duty-rule-drafts/${reference.resource}`,
        { base: service.url, token: service.token, account: account?.token },
      );
      if (status !== 200 || typeof data?.revision !== 'number') throw new Error(data?.error ?? '读取规则失败，请检查服务版本和登录状态');
      setRevision(data.revision);
      setPublished(data.publishedRevision);
      if (!data.revision && !Object.keys(data.rules ?? {}).length) {
        recognize();
      } else {
        setRules(syncPatrolReferences(normalizeDutyRules(data.rules)));
        setMessage('');
        setDirty(false);
      }
      setError('');
    } catch (e) {
      setRules(undefined);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [service?.url, service?.token, account?.token, isAdmin, reference?.resource, duty?.id]);

  useEffect(() => { void load(); }, [load]);

  const save = async (publish = false) => {
    if (publish && (dirty || !revision || !window.confirm("发布已保存的草稿？客户端将获取新的巡检分配规则。"))) return;
    if (!service || !reference || !rules || busy) return;
    // 服务端只会回一句“标签、区域或循环顺序无效”，这里先按同样规则自查，指出具体是哪一项。
    const invalid = validateDraft(rules);
    if (invalid) { setError(invalid); return; }
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const { status, data } = await sourceRequest<{ revision?: number; error?: string }>(
        `api/v1/duty-rule-drafts/${reference.resource}`,
        {
          base: service.url, token: service.token, account: account?.token, method: publish ? 'POST' : 'PUT',
          data: { expectedRevision: revision, rules: publish ? undefined : rules },
        },
      );
      // 409 是版本冲突：本次没有写入，必须保留 dirty 并提示重新载入，否则本地版本号会错位而永久冲突。
      if (status === 409) {
        setError(data?.error ?? '规则已被其他管理员修改，请重新载入后再保存');
        return;
      }
      if (typeof data?.revision !== 'number') {
        setError('电脑服务没有返回规则版本，请重新载入确认是否已保存');
        return;
      }
      setRevision(data.revision);
      setDirty(false);
      if (publish) setPublished(data.revision);
      setMessage(publish ? `已发布 r${data.revision}` : `草稿 r${data.revision} 已保存，尚未发布`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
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
          <button onClick={() => void save()} disabled={!isAdmin || !service || busy || !dirty || !rules}
            className="rounded-lg px-3 py-1 text-sm font-medium text-teal-700 dark:text-teal-300 disabled:opacity-40">
            保存草稿
          </button>
          <button disabled={!isAdmin || !service || busy || dirty || !rules || !revision || revision === publishedRevision}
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
            {!service && <p role="alert">请启用这张表对应的电脑服务，或选择另一张排班表。</p>}
            {error && <div role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-950/40 dark:text-red-300">{error}</div>}
            {message && <div className="rounded-xl bg-teal-50 px-3 py-2 text-xs text-teal-700 dark:bg-teal-950/40 dark:text-teal-300">{message}</div>}
            <div className="flex flex-wrap items-center gap-2 rounded-xl bg-white p-2 dark:bg-gray-800">
              <label htmlFor="rules-duty" className="hidden sm:block text-xs text-gray-500 dark:text-gray-400">排班表</label>
              <select id="rules-duty" value={duty?.id ?? ''} disabled={busy}
                onChange={(e) => {
                  if (dirty && !window.confirm('当前规则尚未保存，确定切换吗？')) return;
                  setQuery(''); setPage(0); setActiveId(e.target.value);
                  localStorage.setItem('current-duty-id', e.target.value);
                }}
                className={inputClass + " min-w-[130px] flex-1"}>
                {published.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
              <button type="button" className="text-xs text-teal-700 dark:text-teal-300" disabled={busy}
                onClick={() => { if (!dirty || window.confirm('放弃当前草稿并重新载入？')) void load(); }}>重新载入</button>
              <button type="button" className="text-xs text-teal-700 dark:text-teal-300" disabled={busy || !rules}
                onClick={() => {
                  if (window.confirm('从本机已下载的排班表重新识别？将替换当前草稿，保存前不会覆盖已存规则。')) recognize();
                }}>从底表识别</button>
              <span className="text-xs text-gray-500 dark:text-gray-400">{dirty ? '未保存' : (revision === publishedRevision ? '已发布' : '草稿') + ' r' + revision}</span>
            </div>

            {rules && !busy && (
              <>
                <div className="grid grid-cols-4 sm:grid-cols-7 gap-1" role="group" aria-label="规则分类">
                  {Object.entries(ruleViews).map(([key,label]) => <button type="button" key={key}
                    aria-pressed={view === key} onClick={() => setView(key)}
                    className={`rounded-lg py-2 text-xs font-medium ${view === key ? 'bg-teal-700 text-white' : 'bg-white text-gray-600 dark:bg-gray-800 dark:text-gray-200'}`}>{label}</button>)}
                </div>
                <div key={view} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                {view === 'preview' && previewDuty && <DutyPatrolPreview key={previewDuty.id} rules={rules} schedule={previewDuty} expanded />}
                {view === 'zones' && <section className="rounded-xl bg-white p-2 shadow-sm dark:bg-gray-800">
                  <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-100">添加标签</h2>
                  <TagLibrary rules={rules} patch={patch} addZone={addZone} />
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    巡检区域可以多层包含，只有最末层带权重。权重越大表示越重要，分配巡检任务时优先补足累计权重较低的人。
                  </p>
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
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">每项用顿号或逗号分隔，按从左到右的顺序轮换；起始日期用于推算从哪一项开始。</p>
                  <div className="mt-3 space-y-2">
                    <label className="block text-xs text-gray-500 dark:text-gray-400">
                      起始日期
                      <input type="date" value={rules.rotation.anchorDate} className={`${inputClass} mt-1`}
                        onChange={(e) => patch(current => ({ ...current, rotation: { ...current.rotation, anchorDate: e.target.value } }))} />
                    </label>
                    {([
                      ['班组顺序', rules.rotation.groupOrder, (value: string[]) => ({ groupOrder: value })],
                      ['白班值班长顺序', rules.rotation.leaders.white, (value: string[]) => ({ leaders: { ...rules.rotation.leaders, white: value } })],
                      ['夜班值班长顺序', rules.rotation.leaders.night, (value: string[]) => ({ leaders: { ...rules.rotation.leaders, night: value } })],
                      ['白班标签顺序', rules.rotation.posts.white, (value: string[]) => ({ posts: { ...rules.rotation.posts, white: value } })],
                      ['夜班标签顺序', rules.rotation.posts.night, (value: string[]) => ({ posts: { ...rules.rotation.posts, night: value } })],
                    ] as const).map(([label, value, change]) => (
                      <label key={label} className="block text-xs text-gray-500 dark:text-gray-400">
                        {label}
                        <input value={joinList(value)} className={`${inputClass} mt-1`}
                          onChange={(e) => patch(current => ({ ...current, rotation: { ...current.rotation, ...change(splitList(e.target.value)) } }))} />
                      </label>
                    ))}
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
