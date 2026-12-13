import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./env";
import { traceNativeRequest } from "./debugConsole";
import { sourceTokenFor } from "./dataSourceRequest";
import { repositorySources, sourcesFingerprint, updateSourcesFingerprint } from "../store/dataSourceStore";
import {
  DataSourceEntry,
  repositoryInfo,
  sourceIdentity,
} from "./sourceConfig";

export const GITHUB_OWNER = "czixue7",
  GITEE_OWNER = "zixue7",
  REPO_NAME = "Test-System",
  REPO_BRANCH = "main";
const cleanPath = (path: string) => path.replace(/^\/+/, "");
export { repositorySources };
export function repoFileUrl(
  source: DataSourceEntry,
  path: string,
  branch = REPO_BRANCH,
): string {
  const { owner, repo } = repositoryInfo(source);
  return source.kind === "github"
    ? `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${cleanPath(path)}`
    : `https://gitee.com/${owner}/${repo}/raw/${branch}/${cleanPath(path)}`;
}
export function repoFileCandidates(
  path: string,
  branch = REPO_BRANCH,
  source?: DataSourceEntry,
): string[] {
  return (source ? [source] : repositorySources()).map((s) =>
    repoFileUrl(s, path, branch),
  );
}
export function contentsApiCandidates(
  path: string,
  branch = REPO_BRANCH,
  source?: DataSourceEntry,
): string[] {
  return (source ? [source] : repositorySources()).map((s) => {
    const { owner, repo } = repositoryInfo(s);
    return s.kind === "github"
      ? `https://api.github.com/repos/${owner}/${repo}/contents/${cleanPath(path)}?ref=${branch}`
      : `https://gitee.com/api/v5/repos/${owner}/${repo}/contents/${cleanPath(path)}?ref=${branch}`;
  });
}
export function parseRepositoryRaw(
  url: string,
): {
  kind: "gitee" | "github";
  url: string;
  path: string;
  branch: string;
} | null {
  const gh = url.match(
    /^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/i,
  );
  if (gh)
    return {
      kind: "github",
      url: `https://github.com/${gh[1]}/${gh[2]}`,
      branch: gh[3],
      path: gh[4],
    };
  const gt = url.match(
    /^https?:\/\/gitee\.com\/([^/]+)\/([^/]+)\/raw\/([^/]+)\/(.+)$/i,
  );
  if (gt)
    return {
      kind: "gitee",
      url: `https://gitee.com/${gt[1]}/${gt[2]}`,
      branch: gt[3],
      path: gt[4],
    };
  return null;
}
export function rawUrlCandidates(url: string): string[] {
  const parsed = parseRepositoryRaw(url);
  if (!parsed) return [url];
  const identity = sourceIdentity({
    ...parsed,
    id: "parsed",
    name: "",
    token: "",
    enabled: true,
  });
  return repositorySources()
    .filter((s) => sourceIdentity(s) === identity)
    .map((s) => repoFileUrl(s, parsed.path, parsed.branch));
}
export function scopedRepoResource(
  source: DataSourceEntry,
  url: string,
): string {
  const parsed = parseRepositoryRaw(url);
  if (parsed) return repoFileUrl(source, parsed.path, parsed.branch);
  if (!/^https?:\/\//i.test(url)) return repoFileUrl(source, url);
  return url;
}
export function releaseMetadataUrl(source: DataSourceEntry): string {
  const { owner, repo } = repositoryInfo(source);
  return source.kind === "gitee"
    ? `${source.url}/releases.json`
    : `https://api.github.com/repos/${owner}/${repo}/releases?per_page=20`;
}

async function readBrowserGiteeFile(url: string): Promise<ArrayBuffer | undefined> {
  if (typeof location === "undefined") return undefined;
  const raw = parseRepositoryRaw(url);
  if (raw?.kind !== "gitee") return undefined;
  const api = new URL(`https://gitee.com/api/v5/repos${new URL(raw.url).pathname}/contents/${raw.path}`);
  api.searchParams.set("ref", decodeURIComponent(raw.branch));
  const response = await fetch(api.href, { cache: "no-store", signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const file = await response.json();
  if (file?.encoding !== "base64" || typeof file.content !== "string") throw new Error("Gitee 文件内容格式无效");
  return Uint8Array.from(atob(file.content), char => char.charCodeAt(0)).buffer;
}

export async function fetchRemoteText(
  candidates: string | string[],
  scope?: "repository",
): Promise<string> {
  const getFingerprint = scope === "repository" ? updateSourcesFingerprint : sourcesFingerprint;
  const fingerprint = getFingerprint();
  const list = [
    ...new Set(typeof candidates === "string" ? [candidates] : candidates),
  ];
  let lastError: unknown;
  for (const url of list) {
    if (fingerprint !== getFingerprint())
      throw new Error("数据来源已修改，请重新获取");
    try {
      const token = scope === "repository" ? undefined : sourceTokenFor(url);
      if (isTauri())
        return await traceNativeRequest("GET", url, token ? { Authorization: "•••" } : {}, () => invoke<string>("fetch_remote_text", {
          url,
          bearerToken: token,
        }), text => ({ status: 200, bodyNote: `已收到文本，${text.length} 字符` }));
      const repositoryFile = token ? undefined : await readBrowserGiteeFile(url);
      if (repositoryFile) return new TextDecoder().decode(repositoryFile);
      const response = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(30000),
        ...(token
          ? {
              headers: { Authorization: `Bearer ${token}` },
              redirect: "error" as const,
            }
          : {}),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(
        list.length
          ? "所有启用的数据来源均不可用"
          : "没有可用的数据来源，请在设置中添加或启用条目",
      );
}
export async function fetchRemoteJson<T>(
  candidates: string | string[],
  scope?: "repository",
): Promise<T> {
  return JSON.parse(await fetchRemoteText(candidates, scope)) as T;
}
export async function fetchRemoteBytes(
  candidates: string | string[],
  tokenOverride?: string,
): Promise<ArrayBuffer> {
  const fingerprint = sourcesFingerprint();
  const list = [
    ...new Set(typeof candidates === "string" ? [candidates] : candidates),
  ];
  let lastError: unknown;
  for (const url of list) {
    if (fingerprint !== sourcesFingerprint())
      throw new Error("数据来源已修改，请重新获取");
    try {
      const token = tokenOverride ?? sourceTokenFor(url);
      if (isTauri()) {
        const data = await traceNativeRequest("GET", url, token ? { Authorization: "•••" } : {}, () => invoke<ArrayBuffer | number[] | Uint8Array>(
          "fetch_remote_bytes",
          { url, bearerToken: token },
        ), bytes => ({ status: 200, bodyNote: `已收到文件，${Array.isArray(bytes) ? bytes.length : bytes.byteLength} 字节` }));
        if (data instanceof ArrayBuffer) return data;
        if (Array.isArray(data)) return new Uint8Array(data).buffer;
        return new Uint8Array(data).buffer;
      }
      const repositoryFile = token ? undefined : await readBrowserGiteeFile(url);
      if (repositoryFile) return repositoryFile;
      const response = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(60000),
        ...(token
          ? {
              headers: { Authorization: `Bearer ${token}` },
              redirect: "error" as const,
            }
          : {}),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.arrayBuffer();
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("没有可用的数据来源");
}
