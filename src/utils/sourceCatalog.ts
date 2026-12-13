import { enabledSources, sourcesFingerprint } from "../store/dataSourceStore";
import { DataSourceEntry, sourceIdentity } from "./sourceConfig";
import { sourceRequest, resolveSourceResource } from "./dataSourceRequest";
import { selectBankVersions, bankTimestamp } from "./bankVersions";
import {
  contentsApiCandidates,
  fetchRemoteJson,
  repoFileCandidates,
  scopedRepoResource,
} from "./remoteRepo";
import type {
  BankIndex,
  BankIndexItem,
  DutyIndex,
  DutyIndexItem,
} from "../types";
type IndexItem = BankIndexItem | DutyIndexItem;
export interface IndexFetchOptions {
  /** 只查询电脑服务来源，供值班表轻量轮询使用 */
  serviceOnly?: boolean;
  /** 自动更新需保留表已绑定的具体服务地址，即使另一个地址发布了同名文件。 */
  keepDutyServiceBindings?: boolean;
  /** 单个仓库来源的最长等待，避免 GitHub 等慢源拖住整体 */
  repoTimeoutMs?: number;
}
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}请求超时`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
type RepoFile = {
  name: string;
  path: string;
  sha: string;
  type: string;
  download_url?: string;
};
async function fromRepository(
  source: DataSourceEntry,
  resource: "bank" | "duty",
) {
  const current = () => {
    if (
      !enabledSources().some((s) => s.id === source.id && s.url === source.url)
    )
      throw new Error("数据来源已删除或停用");
  };
  const bank = resource === "bank",
    systemKey = bank ? "systemBanks" : "systemDuties",
    userKey = bank ? "userBanks" : "userDuties";
  let valid = false;
  let failure: unknown;
  let base: { [key: string]: IndexItem[] } = { [systemKey]: [], [userKey]: [] };
  try {
    const data = await fetchRemoteJson<any>(
      repoFileCandidates(
        bank ? "bank-index.json" : "duty-index.json",
        "main",
        source,
      ),
    );
    if (!Array.isArray(data?.[systemKey]) || !Array.isArray(data?.[userKey]))
      throw new Error("索引格式无效");
    base = data;
    valid = true;
  } catch (error) {
    failure = error;
    /* A repository can use directory discovery without a static index. */
  }
  if (bank) {
    // The published manifest is authoritative for hashes, dates, and stable IDs.
    if (valid) return base;
    const discover = async (directory: string, depth = 0): Promise<BankIndexItem[]> => {
      current();
      if (depth > 5) throw new Error('题库目录层级过深，请生成 bank-index.json');
      const files = await fetchRemoteJson<RepoFile[]>(contentsApiCandidates(directory, 'main', source));
      if (!Array.isArray(files)) throw new Error('题库目录格式无效');
      const items: BankIndexItem[] = files
        .filter(file => file.type === 'file' && file.name.endsWith('.json') && file.download_url)
        .map(file => ({ name: directory.split('/').pop() || file.name, filename: file.name,
          downloadUrl: file.download_url!, sha: file.sha, images: [],
          imagePath: files.some(file => file.type === 'dir' && file.name === 'image') ? `${directory}/image` : undefined }));
      for (const dir of files.filter(file => file.type === 'dir' && file.name !== 'image' && !file.name.startsWith('.') && !/[\\/]/.test(file.name))) {
        items.push(...await discover(`${directory}/${dir.name}`, depth + 1));
      }
      return items;
    };
    const results = await Promise.allSettled([
      discover('banks'),
      discover('Question_bank/private/Question'),
    ]);
    if (results.every(result => result.status === 'rejected')) {
      throw failure instanceof Error ? failure : new Error("无法获取题库索引和目录");
    }
    return {
      systemBanks: results[0].status === 'fulfilled' ? results[0].value : [],
      userBanks: results[1].status === 'fulfilled' ? results[1].value : [],
    };
  }
  const dynamic: IndexItem[] = [];
  try {
    current();
    const dirs = await fetchRemoteJson<RepoFile[]>(
      contentsApiCandidates("Duty_schedule", "main", source),
    );
    if (!Array.isArray(dirs)) throw new Error("目录格式无效");
    valid = true;
    for (const dir of dirs.filter((d) => d.type === "dir")) {
      try {
        current();
        const files = await fetchRemoteJson<RepoFile[]>(
          contentsApiCandidates(dir.path, "main", source),
        );
        if (!Array.isArray(files)) continue;
        const file = files.find(
          (f) => f.type === "file" && f.name.endsWith(".json"),
        );
        if (file?.download_url)
          dynamic.push({
            name: dir.name,
            filename: file.name,
            downloadUrl: file.download_url,
            sha: file.sha,
            ...(bank
              ? {
                  imagePath: files.some(
                    (f) => f.type === "dir" && f.name === "image",
                  )
                    ? `${dir.path}/image`
                    : undefined,
                  images: [],
                }
              : {}),
          });
      } catch {
        /* Keep the remaining directories. */
      }
    }
  } catch (error) {
    failure = error;
    /* A valid static index remains usable. */
  }
  if (!valid)
    throw failure instanceof Error ? failure : new Error("无法获取值班表索引和目录");
  const names = new Set(base[userKey].map((item) => item.filename));
  return {
    [systemKey]: base[systemKey],
    [userKey]: [
      ...base[userKey],
      ...dynamic.filter(item => !names.has(item.filename)),
    ],
  };
}
export async function fetchConfiguredIndex(
  resource: "bank",
  options?: IndexFetchOptions,
): Promise<BankIndex>;
export async function fetchConfiguredIndex(
  resource: "duty",
  options?: IndexFetchOptions,
): Promise<DutyIndex>;
export async function fetchConfiguredIndex(
  resource: "bank" | "duty",
  options: IndexFetchOptions = {},
): Promise<BankIndex | DutyIndex> {
  const sources = enabledSources().filter(
      (source) => !options.serviceOnly || source.kind === "service",
    ),
    fingerprint = sourcesFingerprint();
  if (!sources.length)
    throw new Error("没有启用的数据来源，请在设置中添加或启用条目");
  const bank = resource === "bank",
    systemKey = bank ? "systemBanks" : "systemDuties",
    userKey = bank ? "userBanks" : "userDuties";
  const results = await Promise.allSettled(
    sources.map(async (source) => ({
      source,
      data:
        source.kind === "service"
          ? (
              await sourceRequest<any>(
                bank ? "bank-index.json" : "duty-index.json",
                { base: source.url, token: source.token, account: "" },
              )
            ).data
          : await withTimeout(
              fromRepository(source, resource),
              options.repoTimeoutMs ?? 8000,
              source.name,
            ),
    })),
  );
  if (fingerprint !== sourcesFingerprint())
    throw new Error("数据来源已修改，请重新获取");
  const output: { [key: string]: IndexItem[] } = {
    [systemKey]: [],
    [userKey]: [],
  };
  const seen = new Set<string>();
  let valid = 0;
  const failures: string[] = [];
  for (const [position, result] of results.entries()) {
    if (result.status !== "fulfilled") {
      failures.push(`${sources[position].name}（${result.reason instanceof Error ? result.reason.message : "请求失败"}）`);
      continue;
    }
    const { source, data } = result.value;
    if (!Array.isArray(data?.[systemKey]) || !Array.isArray(data?.[userKey])) {
      failures.push(`${source.name}（索引格式无效）`);
      continue;
    }
    valid++;
    for (const key of [systemKey, userKey])
      for (const item of data[key] as BankIndexItem[]) {
        if (
          !item ||
          typeof item.name !== "string" ||
          typeof item.filename !== "string" ||
          typeof item.downloadUrl !== "string" ||
          (bank && (typeof item.sha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(item.sha)
            || (item.bankId !== undefined && typeof item.bankId !== "string")
            || (item.images !== undefined && (!Array.isArray(item.images) || item.images.some(image => !image || typeof image.filename !== "string" || typeof image.sha !== "string")))))
        )
          continue;
        const group = sourceIdentity(source);
        // 内置服务与本地服务台常常返回同一批值班表（文件名、内容哈希都相同），只是主机不同，
        // 属于同一份表格，按「资源分类 + 原始文件名」跨来源去重，避免下载面板出现重复条目。
        // 题库仍按来源分组去重，不同来源的同名题库是不同版本，需要并列展示。
        const identity = bank
          ? `${group}:${key}:${item.filename}`
          : `${options.keepDutyServiceBindings && source.kind === "service" ? group + ":" : ""}${key}:${item.filename}`;
        if (!bank && seen.has(identity)) continue;
        const filename =
          source.kind === "service"
            ? `service:${encodeURIComponent(source.url)}:${item.filename}`
            : group === "test-system"
              ? item.filename
              : `repo:${encodeURIComponent(group)}:${item.filename}`;
        try {
          const downloadUrl =
            source.kind === "service"
              ? resolveSourceResource(item.downloadUrl, source.url)
              : scopedRepoResource(source, item.downloadUrl);
          const imagePath = item.imagePath
            ? source.kind === "service"
              ? resolveSourceResource(item.imagePath, source.url)
              : contentsApiCandidates(item.imagePath, "main", source)[0]
            : undefined;
          output[key].push({
            ...item,
            filename,
            downloadUrl,
            imagePath,
            sourceId: source.id,
            sourceName: source.name,
            ...(bank ? { sourceAliases: [] } : {}),
            ...(bankTimestamp((item as BankIndexItem).updatedAt) ? { updatedAt: new Date(bankTimestamp((item as BankIndexItem).updatedAt)).toISOString() } : {}),
          });
          seen.add(identity);
        } catch {
          /* Ignore malformed resources without discarding the other sources. */
        }
      }
  }
  if (!valid) throw new Error(`无法获取${bank ? "题库" : "值班表"}索引：${failures.join("、")}`);
  if (bank) return selectBankVersions([
    ...output[systemKey].map(item => ({ item: item as BankIndexItem, section: 'systemBanks' as const })),
    ...output[userKey].map(item => ({ item: item as BankIndexItem, section: 'userBanks' as const })),
  ]);
  return output as unknown as BankIndex | DutyIndex;
}
