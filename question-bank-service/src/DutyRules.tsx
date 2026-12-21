import { ZoneLists, TagLibrary, ShiftTags } from "../../src/components/DutyZoneControls";
import React, { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { deskGet, deskPut, deskPost } from "./deskApi";

import { syncPatrolReferences, normalizeDutyRules, validateDraft, newDutyRuleId as newId,
  formatAssigneeList, parseAssigneeList,
  type DutyRuleZone as Zone, type DutyRules as Rules } from "../../src/utils/dutyRules";
import { inferDutyRules } from "../../src/utils/dutyRuleInference";
import DutyPatrolPreview from "../../src/components/DutyPatrolPreview";

type DutyItem = { name: string; filename: string; updatedAt?: number };
type Loaded = { publishedRevision?: number; revision: number; rules: Rules };
type RuleVersion = {
  revision: number;
  updatedAt?: number;
  current?: boolean;
  summary?: { zones?: number; white?: number; night?: number; drills?: number; roster?: number };
};

const formatVersionTime = (value?: number) => {
  if (!value) return "";
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("zh-CN", { hour12: false });
};

const splitList = (value: string) => value ? value.split(/[,，、]/).map(item => item.trim()) : [];
const joinList = (list?: string[]) => (list ?? []).join("、");
const encodePath = (filename: string) => filename.split("/").map(encodeURIComponent).join("/");

async function readSchedule(filename: string) {
  const { data } = await deskGet<{ data: string }>(`desk-duty-source/${encodePath(filename)}`);
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  const { parseJsonDutyText, parseDutyExcelFile } = await import("../../src/utils/dutyParsers");
  const parsed = /[.]json$/i.test(filename)
    ? parseJsonDutyText(new TextDecoder().decode(bytes), filename)
    : await parseDutyExcelFile(new File([bytes], filename));
  return parsed.schedule;
}


export default function DutyRules({ visible }: { visible: boolean }) {
  const sheetRef = React.useRef<HTMLDivElement>(null);
  const focusNewRow = React.useRef<string>();
  React.useLayoutEffect(() => {
    if (!focusNewRow.current) return;
    const target = focusNewRow.current;
    focusNewRow.current = undefined;
    const input = sheetRef.current?.querySelector<HTMLInputElement>(target === "last" ?
      "tbody tr:last-child input" : `[data-zone="${target}"] input`);
    input?.focus();
    input?.scrollIntoView({ block: "nearest" });
  });
  const [view, setView] = useState("zones");
  const [query, setQuery] = useState("");
  const [duties, setDuties] = useState<DutyItem[]>([]);
  const [active, setActive] = useState("");
  const [source, setSource] = useState<{ filename: string; schedule: Awaited<ReturnType<typeof readSchedule>> }>();
  const [sourceError, setSourceError] = useState("");
  const [rules, setRules] = useState<Rules>();
  const [published, setPublished] = useState(0);
  const [revision, setRevision] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [versions, setVersions] = useState<RuleVersion[]>([]);
  const [versionsBusy, setVersionsBusy] = useState(false);
  const [versionsError, setVersionsError] = useState("");

  const loadCatalog = useCallback(async () => {
    try {
      const value = await deskGet<{ duties: { userDuties: DutyItem[] } }>("catalog");
      const items = value.duties?.userDuties ?? [];
      setDuties(items);
      setActive(current => items.some(item => item.filename === current) ? current : items[0]?.filename ?? "");
      setError("");
    } catch (e) {
      setDuties([]);
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const loadRules = useCallback(async (filename: string, recognize = false) => {
    setSource(undefined);
    setSourceError("");
    if (!filename) { setRules(undefined); setRevision(0); return; }
    setBusy(true);
    try {
      const value = await deskGet<Loaded>(`duty-rule-drafts/${encodePath(filename)}`);
      const infer = recognize || (!value.revision && !Object.keys(value.rules ?? {}).length);
      let draft = normalizeDutyRules(value.rules);
      if (infer) {
        const schedule = await readSchedule(filename);
        setSource({ filename, schedule });
        draft = inferDutyRules(schedule);
      }
      setRules(syncPatrolReferences(draft));
      setPublished(value.publishedRevision ?? value.revision);
      setQuery("");
      setMessage(infer ? "已从底表识别。初始权重为 1，循环顺序按首次出现推测，请核对后保存。" : "");
      setRevision(value.revision ?? 0);
      setDirty(infer);
      setError("");
    } catch (e) {
      if (!recognize) { setRules(undefined); setMessage(""); }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { if (visible) void loadCatalog(); }, [visible, loadCatalog]);
  useEffect(() => { void loadRules(active); }, [active, loadRules]);

  useEffect(() => {
    if (!active || busy || view !== "preview" || source?.filename === active) return;
    let live = true;
    setSourceError("");
    void readSchedule(active).then(schedule => {
      if (live) setSource({ filename: active, schedule });
    }).catch(error => {
      if (live) setSourceError(error instanceof Error ? error.message : String(error));
    });
    return () => { live = false; };
  }, [active, busy, source, view]);

  const save = async (publish = false) => {
    if (publish && (dirty || !revision || !rules)) return;
    if (!rules || !active || busy) return;
    const invalid = validateDraft(rules);
    if (invalid) { setError(invalid); return; }
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const path = `duty-rule-drafts/${encodePath(active)}`;
      const value = publish
        ? await deskPost<Loaded>(path, { expectedRevision: revision })
        : await deskPut<Loaded>(path, { expectedRevision: revision, rules });
      setRevision(value.revision);
      if (publish) setPublished(value.revision);
      setDirty(false);
      setMessage(publish ? `已发布 r${value.revision}` : `草稿 r${value.revision} 已保存，发布后客户端才会更新。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const patch = (change: (current: Rules) => Rules) => {
    setRules(current => (current ? syncPatrolReferences(change(current), current) : current));
    setDirty(true);
    setMessage("");
  };

  useEffect(() => {
    if (!versionsOpen && !publishOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (versionsOpen && !versionsBusy) setVersionsOpen(false);
      if (publishOpen && !busy) setPublishOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [versionsOpen, publishOpen, versionsBusy, busy]);

  const requestPublish = () => {
    if (!rules || !active || busy || dirty || !revision || published === revision) return;
    setPublishOpen(true);
  };

  const openVersions = async () => {
    if (!active || busy) return;
    setVersionsOpen(true);
    setVersionsBusy(true);
    setVersionsError("");
    try {
      const value = await deskGet<{ versions?: RuleVersion[] }>(`duty-rule-versions/${encodePath(active)}`);
      setVersions(value.versions ?? []);
    } catch (e) {
      setVersions([]);
      setVersionsError(e instanceof Error ? e.message : String(e));
    } finally {
      setVersionsBusy(false);
    }
  };

  const rollbackVersion = async (version: RuleVersion) => {
    if (!active || versionsBusy) return;
    const prompt = `撤回发布：把当前发布版本 r${published || "?"} 撤回为 r${version.revision}？\n当前草稿和未保存修改会同步恢复为该版本内容，客户端之后获取撤回后的规则。`;
    if (!window.confirm(prompt)) return;
    setVersionsBusy(true);
    setVersionsError("");
    try {
      await deskPost(`duty-rule-versions/${encodePath(active)}`, { targetRevision: version.revision });
      setVersionsOpen(false);
      await loadRules(active);
      setMessage(`已撤回到发布版本 r${version.revision}，当前草稿已同步恢复。`);
      setError("");
    } catch (e) {
      setVersionsError(e instanceof Error ? e.message : String(e));
    } finally {
      setVersionsBusy(false);
    }
  };



  const addZone = (parentId?: string, label?: string) => {
    const id = newId();
    focusNewRow.current = id;
    patch(current => ({
      ...current,
      zones: [...current.zones, { id, name: label ?? (parentId ? "子区域" : "新区域"), parentId, weight: 1 }],
    }));
  };

  const updateZone = (id: string, change: Partial<Zone>) => patch(current => ({
    ...current,
    zones: current.zones.map(zone => (zone.id === id ? { ...zone, ...change } : zone)),
  }));

  const removeZone = (id: string) => patch(current => {
    const removed = new Set([id]);
    // 一并移除所有后代，避免出现找不到上级的孤立节点。
    for (let changed = true; changed;) {
      changed = false;
      for (const zone of current.zones) {
        if (!removed.has(zone.id) && zone.parentId && removed.has(zone.parentId)) {
          removed.add(zone.id);
          changed = true;
        }
      }
    }
    return {
      ...current,
      zones: current.zones.filter(zone => !removed.has(zone.id))
        .map(zone => (zone.parentId && removed.has(zone.parentId) ? { ...zone, parentId: undefined } : zone)),
      shifts: {
        white: current.shifts.white.map(tag => tag.zoneId && removed.has(tag.zoneId) ? { ...tag, zoneId: undefined } : tag),
        night: current.shifts.night.map(tag => tag.zoneId && removed.has(tag.zoneId) ? { ...tag, zoneId: undefined } : tag),
      },
    };
  });


  return (
    <>
    <section className="panel rules-panel">
      <div className="rules-toolbar">
            <label htmlFor="duty-rules-file">排班表</label>
            <select id="duty-rules-file" value={active} disabled={busy}
              onChange={(e) => {
                if (dirty && !window.confirm("当前规则尚未保存，确定切换吗？")) return;
                setActive(e.target.value);
              }}>
              {duties.map(item => <option key={item.filename} value={item.filename}>{item.name} · {item.filename}</option>)}
            </select>
        <button type="button" className="quiet version-button" disabled={busy || !active}
          aria-haspopup="dialog" aria-expanded={versionsOpen}
          title={`规则独立保存，不改动底表；当前发布版本 ${published > 0 ? `r${published}` : "未发布"}，点击管理版本`}
          onClick={() => void openVersions()}>
          {published > 0 ? `已发布 r${published}` : "未发布"}
        </button>
        <button className="quiet" disabled={busy} onClick={() => void loadCatalog()}>刷新排班表</button>
        <button className="quiet" disabled={busy || !active} onClick={() => { if (!dirty || window.confirm("放弃当前草稿并重新载入？")) void loadRules(active); }}>重新载入</button>
        <button className="quiet" disabled={busy || !active} onClick={() => {
          if (window.confirm("从发布底表重新识别？这会替换当前草稿，保存前不会覆盖已存规则。")) void loadRules(active, true);
        }}>从底表识别</button>
        <button disabled={busy || !dirty || !rules} onClick={() => void save()}>保存草稿</button>
        <button className="primary" disabled={busy || dirty || !rules || !revision || published === revision}
          onClick={requestPublish}>发布</button>
      </div>
      {error && <p className="notice error">{error}</p>}
      {message && <p className="hint">{message}</p>}
      {busy ? <p className="hint">正在处理排班表…</p> : duties.length === 0 ? (
        <p className="empty-small">公开目录里还没有值班表。请先在「题库目录」中添加类型为“值班表”的目录。</p>
      ) : (
        <>
          {rules && (
            <>
              <div className="rules-views" role="group" aria-label="规则分类">
                {([
                  ["zones", "添加标签", rules.zones.length + (rules.tagLibrary?.length ?? 0)],
                  ["white", "白班标签", rules.shifts.white.length],
                  ["night", "夜班标签", rules.shifts.night.length],
                  ["drills", "演练", rules.drills.length],
                  ["roster", "班组名单", rules.roster.length],
                  ["rotation", "循环顺序"], ["preview", "分配预览"],
                ] as const).map(([key, label, count]) => (
                  <button key={key} aria-pressed={view === key} onClick={() => setView(key)}>
                    {label}{count !== undefined && <span>{count}</span>}
                  </button>
                ))}
                {view === "drills" && <input className="rule-search" type="search" placeholder="搜索演练名称、场景、专业或周次" aria-label="搜索演练" value={query} onChange={e => setQuery(e.target.value)} />}
              </div>
              <div ref={sheetRef} className={"rule-sheet sheet-" + view} key={view}
                onClick={event => {
                  const target = event.target;
                  if (view !== "zones" && target instanceof Element && target.closest(".rule-sheet > .actions button")) {
                    focusNewRow.current = "last";
                  }
                }}>
              {view === "preview" && (source?.filename === active
                ? <DutyPatrolPreview key={active} rules={rules} schedule={source.schedule} expanded />
                : <p role="status">{sourceError || "正在读取排班表…"}</p>)}
              {view === "zones" && <>
              <TagLibrary rules={rules} patch={patch} addZone={addZone} />
              <p className="hint">巡检区域 · 子区域齐全时合并显示上级名称。仅末级区域参与权重分配。</p>
                <ZoneLists rules={rules} patch={patch} addZone={addZone}
                  updateZone={updateZone} removeZone={removeZone} />

              </>}
              {(view === 'white' || view === 'night') &&
                <ShiftTags key={view} side={view} rules={rules} patch={patch} />}

              {view === "drills" && <>
              <div className="table-wrap" tabIndex={0}>
                <table>
                  <thead>
                    <tr><th>名称</th><th>周次</th><th>场景</th><th>专业</th><th>操作</th></tr>
                  </thead>
                  <tbody>
                    {rules.drills.map((drill, index) => ![drill.name, drill.scene, drill.major, drill.week]
                      .join(" ").toLowerCase().includes(query.trim().toLowerCase()) ? null : (
                      <tr key={index}>
                        <td><input value={drill.name} aria-label="演练名称"
                          onChange={(e) => patch(current => ({ ...current, drills: current.drills.map((item, i) => i === index ? { ...item, name: e.target.value } : item) }))} /></td>
                        <td><input type="number" min={1} max={53} value={drill.week ?? ""} aria-label="周次"
                          onChange={(e) => patch(current => ({ ...current, drills: current.drills.map((item, i) => i === index ? { ...item, week: e.target.value === "" ? undefined : Number(e.target.value) } : item) }))} /></td>
                        <td><input value={drill.scene ?? ""} aria-label="场景"
                          onChange={(e) => patch(current => ({ ...current, drills: current.drills.map((item, i) => i === index ? { ...item, scene: e.target.value || undefined } : item) }))} /></td>
                        <td><input value={drill.major ?? ""} aria-label="专业"
                          onChange={(e) => patch(current => ({ ...current, drills: current.drills.map((item, i) => i === index ? { ...item, major: e.target.value || undefined } : item) }))} /></td>
                        <td className="actions">
                          <button className="danger" onClick={() => patch(current => ({ ...current, drills: current.drills.filter((_, i) => i !== index) }))}>删除</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="actions">
                <button className="quiet" onClick={() => { setQuery(""); patch(current => ({ ...current, drills: [...current.drills, { name: "新演练" }] })); }}>添加演练</button>
              </div>

              </>}
              {view === "roster" && <>
              <div className="table-wrap" tabIndex={0}>
                <table>
                  <thead><tr><th>班组</th><th>值班长</th><th>人员（用顿号或逗号分隔）</th><th>操作</th></tr></thead>
                  <tbody>
                    {rules.roster.map((group, index) => (
                      <tr key={index}>
                        <td><input value={group.group} aria-label="班组"
                          onChange={(e) => patch(current => ({ ...current, roster: current.roster.map((item, i) => i === index ? { ...item, group: e.target.value } : item) }))} /></td>
                        <td><input value={group.leader ?? ""} aria-label="值班长" placeholder="值班长"
                          onChange={(e) => patch(current => ({ ...current, roster: current.roster.map((item, i) => i === index ? { ...item, leader: e.target.value } : item) }))} /></td>
                        <td><input value={joinList(group.members)} aria-label="人员"
                          onChange={(e) => patch(current => ({ ...current, roster: current.roster.map((item, i) => i === index ? { ...item, members: splitList(e.target.value) } : item) }))} /></td>
                        <td className="actions">
                          <button className="danger" onClick={() => patch(current => ({ ...current, roster: current.roster.filter((_, i) => i !== index) }))}>删除</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="actions">
                <button className="quiet" onClick={() => patch(current => ({ ...current, roster: [...current.roster, { group: "", members: [] }] }))}>添加班组</button>
              </div>

              </>}
              {view === "rotation" && <>
              <p className="hint">每项一行由顿号或逗号分隔，按从左到右的顺序轮换。起始日期用于推算从哪一项开始。单个标签按填写的名单顺序逐轮换人，巡检区域仍按权重分配。</p>
              <div className="form-grid">
                <div className="field">
                  <label htmlFor="rules-anchor">起始日期</label>
                  <input id="rules-anchor" type="date" value={rules.rotation.anchorDate}
                    onChange={(e) => patch(current => ({ ...current, rotation: { ...current.rotation, anchorDate: e.target.value } }))} />
                </div>
                <div className="field">
                  <label htmlFor="rules-groups">班组顺序</label>
                  <input id="rules-groups" value={joinList(rules.rotation.groupOrder)}
                    onChange={(e) => patch(current => ({ ...current, rotation: { ...current.rotation, groupOrder: splitList(e.target.value) } }))} />
                </div>
                <div className="field">
                  <label htmlFor="rules-patrol-groups">参与巡检分配的班组</label>
                  <input id="rules-patrol-groups" value={joinList(rules.rotation.patrolGroups)} placeholder="留空表示全部班组参与"
                    onChange={(e) => patch(current => ({ ...current, rotation: { ...current.rotation, patrolGroups: splitList(e.target.value) } }))} />
                </div>
                <div className="field">
                  <label htmlFor="rules-posts-white">白班标签顺序</label>
                  <input id="rules-posts-white" value={joinList(rules.rotation.posts.white)}
                    onChange={(e) => patch(current => ({ ...current, rotation: { ...current.rotation, posts: { ...current.rotation.posts, white: splitList(e.target.value) } } }))} />
                </div>
                <div className="field">
                  <label htmlFor="rules-posts-night">夜班标签顺序</label>
                  <input id="rules-posts-night" value={joinList(rules.rotation.posts.night)}
                    onChange={(e) => patch(current => ({ ...current, rotation: { ...current.rotation, posts: { ...current.rotation.posts, night: splitList(e.target.value) } } }))} />
                </div>
                {(["white", "night"] as const).map(side => {
                  const order = rules.rotation.posts[side];
                  const rank = (name: string) => order.includes(name) ? order.indexOf(name) : Number.MAX_SAFE_INTEGER;
                  const tags = rules.shifts[side]
                    .filter(tag => tag.kind !== "patrol")
                    .sort((a, b) => rank(a.name) - rank(b.name));
                  if (!tags.length) return null;
                  const sideLabel = side === "white" ? "白班" : "夜班";
                  return tags.map(tag => (
                    <div className="field" key={`${side}-${tag.id}`}>
                      <label htmlFor={`rules-assign-${side}-${tag.id}`}>{sideLabel} · {tag.name} 名单</label>
                      <input id={`rules-assign-${side}-${tag.id}`}
                        value={formatAssigneeList(rules.rotation.assignees?.[side]?.[tag.name] ?? [])}
                        placeholder="按轮换顺序填写姓名；同一天多人用 / 分组，组内用顿号或逗号分隔"
                        onChange={(e) => patch(current => {
                          const assignees = {
                            white: { ...(current.rotation.assignees?.white ?? {}) },
                            night: { ...(current.rotation.assignees?.night ?? {}) },
                          };
                          assignees[side] = { ...assignees[side], [tag.name]: parseAssigneeList(e.target.value) };
                          return { ...current, rotation: { ...current.rotation, assignees } };
                        })} />
                    </div>
                  ));
                })}
              </div>
              </>}
              </div>
            </>
          )}
        </>
      )}
    </section>
    {versionsOpen && typeof document !== "undefined" && createPortal(
      <div className="version-overlay" role="presentation"
        onClick={() => { if (!versionsBusy) setVersionsOpen(false); }}>
        <div className="version-dialog" role="dialog" aria-modal="true" aria-labelledby="duty-version-title"
          onClick={event => event.stopPropagation()}>
          <div className="version-head">
            <div>
              <h2 id="duty-version-title">发布版本管理</h2>
              <p>{active || "未选择排班表"} · 规则独立保存，不改动底表</p>
            </div>
            <button type="button" className="quiet version-close" aria-label="关闭版本管理"
              disabled={versionsBusy} onClick={() => setVersionsOpen(false)}>×</button>
          </div>
          <div className="version-body">
            {versionsError && <p className="notice error">{versionsError}</p>}
            {versionsBusy && versions.length === 0 ? <p className="hint">正在读取发布版本…</p>
              : versions.length === 0 ? (
                <p className="empty-small">还没有发布版本。发布草稿后，这里会保留历史发布版本，可在出现问题时撤回。</p>
              ) : (
                <ul className="version-list">
                  {versions.map(version => (
                    <li key={version.revision} className={`version-item${version.current ? " is-current" : ""}`}>
                      <div className="version-info">
                        <div className="version-line">
                          <strong>r{version.revision}</strong>
                          {version.current && <span className="version-badge">当前发布</span>}
                          {version.updatedAt ? <small>{formatVersionTime(version.updatedAt)}</small> : null}
                        </div>
                        {version.summary && (
                          <p className="version-summary">
                            区域 {version.summary.zones ?? 0} · 白班标签 {version.summary.white ?? 0} · 夜班标签 {version.summary.night ?? 0}
                            {" · "}演练 {version.summary.drills ?? 0} · 班组 {version.summary.roster ?? 0}
                          </p>
                        )}
                      </div>
                      {!version.current && (
                        <button type="button" className="version-rollback" disabled={versionsBusy || busy}
                          onClick={() => void rollbackVersion(version)}>撤回到此版本</button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            <p className="version-note">撤回会把当前发布版本切回所选版本，并把当前草稿恢复为该版本内容；所有历史发布版本都会保留，可再次撤回。</p>
          </div>
        </div>
      </div>,
      document.body,
    )}
    {publishOpen && typeof document !== "undefined" && createPortal(
      <div className="version-overlay" role="presentation"
        onClick={() => { if (!busy) setPublishOpen(false); }}>
        <div className="version-dialog publish-confirm" role="dialog" aria-modal="true"
          aria-labelledby="duty-publish-title" onClick={event => event.stopPropagation()}>
          <div className="publish-confirm-head">
            <span className="publish-confirm-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 16V4" /><path d="m7 9 5-5 5 5" /><path d="M5 20h14" />
              </svg>
            </span>
            <div>
              <h2 id="duty-publish-title">确认发布新版本？</h2>
              <p>发布后客户端将获取新的巡检分配规则，原发布版本会保留在版本历史中。</p>
            </div>
          </div>
          <div className="publish-confirm-body">
            <div className="publish-confirm-summary">
              <div><span>排班表</span><strong>{active || "未选择"}</strong></div>
              <div><span>本次发布版本</span><strong>r{revision}</strong></div>
              <div><span>当前发布版本</span><strong>{published > 0 ? `r${published}` : "未发布"}</strong></div>
              <div><span>发布后可撤回</span><strong>在版本管理中随时恢复旧版本</strong></div>
            </div>
          </div>
          <div className="publish-confirm-actions">
            <button type="button" className="quiet" disabled={busy} onClick={() => setPublishOpen(false)}>取消</button>
            <button type="button" className="primary" disabled={busy}
              onClick={() => { setPublishOpen(false); void save(true); }}>
              {busy ? "正在发布…" : "确认发布"}
            </button>
          </div>
        </div>
      </div>,
      document.body,
    )}
    </>
  );
}
