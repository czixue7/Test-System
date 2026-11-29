import React, { useCallback, useEffect, useState } from "react";
import { deskGet, deskLogin, deskLogout, deskPost, accountToken, type DeskUser } from "./deskApi";

const time = (n: number) => new Date(n * 1000).toLocaleString("zh-CN", { hour12: false });

export default function AccountAdmin() {
  const [me, setMe] = useState<DeskUser | null>(null);
  const [users, setUsers] = useState<DeskUser[]>([]);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"admin" | "member">("member");
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!accountToken()) {
      setMe(null);
      setUsers([]);
      return;
    }
    try {
      const value = await deskGet<{ user: DeskUser }>("accounts/me");
      setMe(value.user);
      if (value.user.role === "admin") {
        const list = await deskGet<{ users: DeskUser[] }>("accounts");
        setUsers(list.users);
      } else {
        setUsers([]);
      }
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setMe(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!me) {
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>账户管理</h2>
          <small>使用内置管理员 admin 登录后管理账号</small>
        </div>
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const user = await deskLogin(username, password);
              setMe(user);
              setPassword("");
              const list = user.role === "admin"
                ? (await deskGet<{ users: DeskUser[] }>("accounts")).users
                : [];
              setUsers(list);
              setMessage(`已登录：${user.username}`);
            });
          }}
        >
          <label className="field">
            账号
            <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
          </label>
          <label className="field">
            密码
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
            />
          </label>
          <div className="actions">
            <button className="primary" disabled={busy}>登录</button>
          </div>
        </form>
        {error && <p className="notice">{error}</p>}
        <p className="hint">首次使用内置管理员 <strong>admin</strong> / <strong>admin</strong> 登录。</p>
      </section>
    );
  }

  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <h2>账户管理</h2>
          <span className="quiet">
            当前：<strong>{me.username}</strong>（{me.role === "admin" ? "管理员" : "成员"}）
          </span>
          <button
            className="danger"
            disabled={busy}
            onClick={() => void run(async () => {
              await deskLogout();
              setMe(null);
              setUsers([]);
              setMessage("已退出登录");
            })}
          >
            退出
          </button>
        </div>
        {error && <p className="notice">{error}</p>}
        {message && <p className="hint">{message}</p>}
        {me.role === "admin" ? (
          <>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>账号</th>
                    <th>角色</th>
                    <th>状态</th>
                    <th>创建时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((user) => (
                    <tr key={user.id}>
                      <td>{user.username}</td>
                      <td>{user.role === "admin" ? "管理员" : "成员"}</td>
                      <td>{user.enabled ? "已开通" : "待开通"}</td>
                      <td>{time(user.createdAt)}</td>
                      <td>
                        <button
                          className={user.enabled ? "danger" : "primary"}
                          disabled={busy || user.username === "admin"}
                          onClick={() => void run(async () => {
                            await deskPost(`accounts/${user.id}/enabled`, { enabled: !user.enabled });
                            const list = await deskGet<{ users: DeskUser[] }>("accounts");
                            setUsers(list.users);
                            setMessage(user.enabled ? `已停用 ${user.username}` : `已开通 ${user.username}`);
                          })}
                        >
                          {user.enabled ? "停用" : "开通"}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {users.length === 0 && <p className="empty-small">暂无账号</p>}
          </>
        ) : (
          <p className="hint">仅管理员可查看和开通账号。</p>
        )}
      </section>
      {me.role === "admin" && (
        <section className="panel">
          <div className="panel-head">
            <h2>新建账号</h2>
            <small>自助注册的账号默认未开通，需要在这里开通</small>
          </div>
          <form
            className="form-grid"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await deskPost("accounts/create", { username, password, role, enabled });
                const list = await deskGet<{ users: DeskUser[] }>("accounts");
                setUsers(list.users);
                setMessage(`已创建 ${username}`);
                setUsername("");
                setPassword("");
              });
            }}
          >
            <label className="field">
              账号
              <input value={username} onChange={(e) => setUsername(e.target.value)} required />
            </label>
            <label className="field">
              初始密码
              <input value={password} onChange={(e) => setPassword(e.target.value)} required minLength={6} />
            </label>
            <label className="field">
              角色
              <select value={role} onChange={(e) => setRole(e.target.value as "admin" | "member")}>
                <option value="member">成员</option>
                <option value="admin">管理员</option>
              </select>
            </label>
            <label className="field">
              状态
              <select value={enabled ? "1" : "0"} onChange={(e) => setEnabled(e.target.value === "1")}>
                <option value="1">直接开通</option>
                <option value="0">暂不开通</option>
              </select>
            </label>
            <div className="actions">
              <button className="primary" disabled={busy}>创建</button>
            </div>
          </form>
        </section>
      )}
    </>
  );
}
