import React, { useState } from "react";
import { useDataSourceStore } from "../store/dataSourceStore";
import { sourceRequest } from "../utils/dataSourceRequest";

type DeskUser = { id: string; username: string; role: string; enabled: boolean };

/** 登录电脑服务账号。只有提交修改和审批需要账号，读取内容仍用访问密钥。 */
export default function AccountPanel() {
  const { sources, syncSourceId, account, setAccount } = useDataSourceStore();
  const service = sources.find(
    (s) => s.id === syncSourceId && s.enabled && s.kind === "service",
  );
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  if (!service) return null;

  const call = async <T,>(path: string, data?: unknown): Promise<T> => {
    const { data: body } = await sourceRequest<T>(`api/v1/accounts${path}`, {
      base: service.url,
      token: service.token,
      method: "POST",
      data,
    });
    return body;
  };

  const run = async (task: () => Promise<string>) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      setMessage(await task());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const login = () =>
    run(async () => {
      const result = await call<{ token: string; user: DeskUser }>("/login", {
        username: username.trim(),
        password,
      });
      setAccount({
        token: result.token,
        username: result.user.username,
        role: result.user.role === "admin" ? "admin" : "member",
      });
      setPassword("");
      return `已登录 ${result.user.username}`;
    });

  const register = () =>
    run(async () => {
      await call("/register", { username: username.trim(), password });
      setPassword("");
      return "注册成功，等待管理员在服务台开通";
    });

  const logout = () =>
    run(async () => {
      try {
        await call("/logout");
      } catch {
        // 令牌失效也应允许在本机退出。
      }
      setAccount(null);
      return "已退出账号";
    });

  return (
    <section className="bg-white dark:bg-gray-800 rounded-2xl shadow-md overflow-hidden">
      <div className="px-4 py-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <svg className="w-5 h-5 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
            </svg>
            <span className="text-sm font-medium text-gray-700 dark:text-gray-200">修改账号</span>
          </div>
          {account && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void logout()}
              className="px-2.5 py-1 rounded-lg text-xs text-gray-600 dark:text-gray-300 bg-gray-100 dark:bg-gray-700 disabled:opacity-50"
            >
              退出
            </button>
          )}
        </div>
        {account ? (
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            已登录 <span className="font-medium text-gray-700 dark:text-gray-200">{account.username}</span>
            {account.role === "admin" ? "（管理员，修改直接生效）" : "（修改需管理员审核）"}
          </p>
        ) : (
          <>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              提交值班表修改需要登录电脑服务账号；浏览和下载内容不受影响。
            </p>
            <form
              className="mt-3 grid grid-cols-2 gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!busy) void login();
              }}
            >
              <input
                value={username}
                disabled={busy}
                autoComplete="username"
                placeholder="账号"
                onChange={(e) => setUsername(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg text-sm bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-400"
              />
              <input
                type="password"
                value={password}
                disabled={busy}
                autoComplete="current-password"
                placeholder="密码"
                onChange={(e) => setPassword(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg text-sm bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-400"
              />
              <button
                type="submit"
                disabled={busy || !username.trim() || !password}
                className="px-3 py-1.5 rounded-lg text-sm font-medium bg-blue-500 text-white disabled:opacity-50"
              >
                登录
              </button>
              <button
                type="button"
                disabled={busy || !username.trim() || !password}
                onClick={() => void register()}
                className="px-3 py-1.5 rounded-lg text-sm font-medium border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 disabled:opacity-50"
              >
                注册
              </button>
            </form>
            <p className="mt-2 text-xs text-gray-400 dark:text-gray-500">
              注册后需管理员在服务台「账户」页开通才能登录。
            </p>
          </>
        )}
        {message && <p role="status" className="mt-2 text-xs text-green-600 dark:text-green-400">{message}</p>}
        {error && <p role="alert" className="mt-2 text-xs text-red-500">{error}</p>}
      </div>
    </section>
  );
}
