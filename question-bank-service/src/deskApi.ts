import { invoke } from "@tauri-apps/api/core";

const STORAGE_KEY = "desk-account-token";
let token = localStorage.getItem(STORAGE_KEY) ?? "";

export const accountToken = () => token;

export function setAccountToken(next: string) {
  token = next;
  if (next) localStorage.setItem(STORAGE_KEY, next);
  else localStorage.removeItem(STORAGE_KEY);
}

type DeskResponse = { status: number; body: string };

async function call(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<DeskResponse> {
  const result = await invoke<DeskResponse>("desk_request", {
    method,
    path: `api/v1/${path}`,
    accountToken: token || null,
    body: body === undefined ? null : JSON.stringify(body),
  });
  return result;
}

function parse(result: DeskResponse): any {
  try {
    return result.body ? JSON.parse(result.body) : null;
  } catch {
    return result.body;
  }
}

export async function deskGet<T>(path: string): Promise<T> {
  const result = await call("GET", path);
  if (result.status >= 400) {
    throw new Error(parse(result)?.error ?? `请求失败（${result.status}）`);
  }
  return parse(result) as T;
}

export async function deskPost<T>(path: string, body?: unknown): Promise<T> {
  const result = await call("POST", path, body);
  if (result.status >= 400) {
    throw new Error(parse(result)?.error ?? `请求失败（${result.status}）`);
  }
  return parse(result) as T;
}

export async function deskPut<T>(path: string, body?: unknown): Promise<T> {
  const result = await call("PUT", path, body);
  if (result.status >= 400) {
    throw new Error(parse(result)?.error ?? `请求失败（${result.status}）`);
  }
  return parse(result) as T;
}

export type DeskUser = {
  id: string;
  username: string;
  role: "admin" | "member";
  enabled: boolean;
  createdAt: number;
};

export async function deskLogin(username: string, password: string): Promise<DeskUser> {
  const result = await call("POST", "accounts/login", { username, password });
  const data = parse(result);
  if (result.status >= 400) throw new Error(data?.error ?? "登录失败");
  setAccountToken(data.token);
  return data.user as DeskUser;
}

export async function deskLogout(): Promise<void> {
  if (!token) return;
  await call("POST", "accounts/logout").catch(() => undefined);
  setAccountToken("");
}
