import React, { useEffect, useState } from "react";
import Modal from "./Modal";
import { useDataSourceStore } from "../store/dataSourceStore";
import { sourceRequest } from "../utils/dataSourceRequest";

type DeskUser = { id: string; username: string; role: string; enabled: boolean };

const inputClass =
  "w-full pl-9 pr-3 py-2.5 rounded-xl text-sm bg-gray-50 dark:bg-gray-700/70 text-gray-800 dark:text-gray-100 " +
  "border border-gray-200 dark:border-gray-600 placeholder-gray-400 focus:outline-none focus:ring-2 " +
  "focus:ring-blue-400 focus:border-transparent transition disabled:opacity-60";

/** 电脑服务账号：放在「我的」页菜单里，登录后才能提交值班表修改。 */
export default function AccountDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { sources, syncSourceId, account, setAccount } = useDataSourceStore();
  const service = sources.find(
    (s) => s.id === syncSourceId && s.enabled && s.kind === "service",
  );
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) {
      setPassword("");
      setMessage("");
      setError("");
    }
  }, [open]);

  const call = async <T,>(path: string, data?: unknown): Promise<T> => {
    if (!service) throw new Error("请先在设置中选择一个电脑服务来源");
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
        base: service?.url,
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

  const canSubmit = !busy && !!username.trim() && !!password;
  const isAdmin = account?.role === "admin";

  return (
    <Modal open={open} onClose={onClose} className="rounded-2xl w-full max-w-sm overflow-hidden">
      <div className="px-5 pt-5 pb-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-blue-500 to-blue-600 flex items-center justify-center shadow-md shadow-blue-500/20">
            <svg className="text-white" width="22" height="22" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
            </svg>
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-gray-800 dark:text-white">电脑服务账号</h2>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {service ? service.url.replace(/^https?:\/\//, "") : "未配置电脑服务来源"}
            </p>
          </div>
        </div>

        {!service ? (
          <p className="mt-4 rounded-xl bg-amber-50 dark:bg-amber-900/20 px-3 py-2.5 text-xs text-amber-700 dark:text-amber-300">
            还没有启用的电脑服务来源。请先到「设置 → 数据来源」添加并启用，再回到这里登录。
          </p>
        ) : account ? (
          <div className="mt-4">
            <div className="flex items-center gap-3 rounded-2xl bg-gray-50 dark:bg-gray-700/60 px-3.5 py-3">
              <div className="w-10 h-10 rounded-full bg-white dark:bg-gray-800 ring-2 ring-blue-500/30 flex items-center justify-center text-sm font-semibold text-blue-600 dark:text-blue-400 uppercase">
                {account.username.slice(0, 1)}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium text-gray-800 dark:text-gray-100">{account.username}</span>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    isAdmin
                      ? "bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300"
                      : "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
                  }`}>
                    {isAdmin ? "管理员" : "成员"}
                  </span>
                </div>
                <p className="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                  {isAdmin ? "修改直接写入共享值班表" : "修改提交后由管理员审核"}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void logout()}
              className="mt-3 w-full py-2.5 rounded-xl text-sm font-medium text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 hover:bg-red-100 dark:hover:bg-red-900/30 transition-colors disabled:opacity-50"
            >
              退出登录
            </button>
          </div>
        ) : (
          <>
            <p className="mt-3 text-xs leading-relaxed text-gray-500 dark:text-gray-400">
              登录后可提交值班表修改；浏览、下载和本地标注不受影响。
            </p>
            <form
              className="mt-4 space-y-2.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (canSubmit) void login();
              }}
            >
              <div className="relative">
                <svg className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                </svg>
                <input
                  value={username}
                  disabled={busy}
                  autoComplete="username"
                  placeholder="账号"
                  aria-label="账号"
                  onChange={(e) => setUsername(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div className="relative">
                <svg className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4" />
                </svg>
                <input
                  type="password"
                  value={password}
                  disabled={busy}
                  autoComplete="current-password"
                  placeholder="密码"
                  aria-label="密码"
                  onChange={(e) => setPassword(e.target.value)}
                  className={inputClass}
                />
              </div>
              <button
                type="submit"
                disabled={!canSubmit}
                className="w-full py-2.5 rounded-xl text-sm font-semibold text-white bg-gradient-to-r from-blue-500 to-blue-600 shadow-sm shadow-blue-500/20 hover:from-blue-600 hover:to-blue-700 transition-colors disabled:opacity-50"
              >
                {busy ? "处理中…" : "登录"}
              </button>
              <button
                type="button"
                disabled={!canSubmit}
                onClick={() => void register()}
                className="w-full py-2.5 rounded-xl text-sm font-medium text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors disabled:opacity-50"
              >
                注册新账号
              </button>
            </form>
            <p className="mt-2.5 text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">
              注册后需管理员在服务台「账户」页开通才能登录。
            </p>
          </>
        )}

        {message && (
          <p role="status" className="mt-3 flex items-start gap-1.5 text-xs text-green-700 dark:text-green-400">
            <svg className="mt-0.5 w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="m5 13 4 4L19 7" />
            </svg>
            {message}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-3 flex items-start gap-1.5 text-xs text-red-600 dark:text-red-400">
            <svg className="mt-0.5 w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 9v4m0 4h.01M12 3l9 16H3l9-16z" />
            </svg>
            {error}
          </p>
        )}
      </div>

      <div className="px-5 pb-5">
        <button
          type="button"
          onClick={onClose}
          className="w-full py-2.5 rounded-xl text-sm font-medium text-gray-600 dark:text-gray-300 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors"
        >
          关闭
        </button>
      </div>
    </Modal>
  );
}
