import React, { useCallback, useEffect, useMemo, useState } from "react";
import { deskGet, deskPost } from "./deskApi";

type Approval = {
  id: string;
  batchId: string;
  accountName: string;
  resourceId: string;
  relative: string;
  revision: number;
  targetRevision: number;
  createdAt: number;
  changes: Record<string, unknown>;
  current: Record<string, unknown>;
};

type DecideResult = { revision: number; applied: string[]; rejected: string[]; pending: string[] };

const time = (n: number) => new Date(n * 1000).toLocaleString("zh-CN", { hour12: false });

/** 只展示与人员、班次有关的可读字段，避免整段 JSON 挤在一行。 */
function preview(value: unknown): string {
  if (value === null || value === undefined) return "（无）";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.length ? value.map(preview).join(" / ") : "（空）";
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const parts: string[] = [];
    if (record.date) parts.push(String(record.date));
    if (record.group) parts.push(`${record.group} 组`);
    if (record.shiftType) parts.push(String(record.shiftType));
    if (record.person) parts.push(String(record.person));
    if (record.title) parts.push(String(record.title));
    if (record.posts) parts.push(preview(record.posts));
    if (record.name && !record.person) parts.push(String(record.name));
    return parts.length ? parts.join(" · ") : JSON.stringify(value);
  }
  return String(value);
}

export default function DutyApprovals() {
  const [items, setItems] = useState<Approval[]>([]);
  const [activeId, setActiveId] = useState("");
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const value = await deskGet<{ items: Approval[] }>("duty-approvals");
      setItems(value.items);
      setError("");
      setActiveId((current) => value.items.some((item) => item.id === current)
        ? current
        : value.items[0]?.id ?? "");
    } catch (e) {
      setItems([]);
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(load, 15000);
    return () => clearInterval(timer);
  }, [load]);

  const active = useMemo(() => items.find((item) => item.id === activeId), [items, activeId]);
  const keys = useMemo(() => (active ? Object.keys(active.changes).sort() : []), [active]);

  useEffect(() => {
    // 切换审批项时默认全选，管理员可按需取消。
    setChecked(new Set(keys));
  }, [activeId, keys.join("|")]);

  const decide = async (approve: string[], reject: string[]) => {
    if (!active || busy || (!approve.length && !reject.length)) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await deskPost<DecideResult>(`duty-approvals/${active.id}/decide`, { approve, reject });
      setMessage(`已通过 ${result.applied.length} 项，已驳回 ${result.rejected.length} 项，剩余 ${result.pending.length} 项待审核`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>修改审核</h2>
        <small>{items.length} 份提交，共 {items.reduce((sum, item) => sum + Object.keys(item.changes).length, 0)} 项修改</small>
        <button className="quiet" disabled={busy} onClick={() => void load()}>刷新</button>
      </div>
      {error && <p className="notice">{error}</p>}
      {message && <p className="hint">{message}</p>}
      {items.length === 0 ? (
        <p className="empty-small">暂无待审核的修改</p>
      ) : (
        <div className="traffic-workspace">
          <div className="api-profile-list">
            {items.map((item) => (
              <button
                key={item.id}
                className={item.id === activeId ? "active" : ""}
                disabled={busy}
                onClick={() => { setActiveId(item.id); setMessage(""); }}
              >
                <strong>{item.relative}</strong>
                <span>{item.accountName} · {Object.keys(item.changes).length} 项 · {time(item.createdAt)}</span>
              </button>
            ))}
          </div>
          {active && (
            <div>
              <p className="hint">
                提交人 {active.accountName || "未登录客户端"}，基于共享版本 r{active.targetRevision}（当前 r{active.revision}）。
              </p>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>
                        <input
                          type="checkbox"
                          aria-label="全选"
                          checked={checked.size === keys.length && keys.length > 0}
                          onChange={(e) => setChecked(e.target.checked ? new Set(keys) : new Set())}
                        />
                      </th>
                      <th>字段</th>
                      <th>当前值</th>
                      <th>提交值</th>
                    </tr>
                  </thead>
                  <tbody>
                    {keys.map((key) => (
                      <tr key={key}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`通过 ${key}`}
                            checked={checked.has(key)}
                            onChange={(e) => {
                              setChecked((current) => {
                                const next = new Set(current);
                                if (e.target.checked) next.add(key);
                                else next.delete(key);
                                return next;
                              });
                            }}
                          />
                        </td>
                        <td className="request-resource">{key}</td>
                        <td>{preview(active.current[key])}</td>
                        <td>{preview(active.changes[key])}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="actions">
                <button className="primary" disabled={busy || checked.size === 0}
                  onClick={() => void decide(keys.filter(key => checked.has(key)), [])}>
                  通过所选（{checked.size}）
                </button>
                <button className="danger" disabled={busy}
                  onClick={() => void decide([], keys)}>
                  全部驳回
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
