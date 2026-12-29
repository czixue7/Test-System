import assert from "node:assert/strict";

// Controlled data only: never contact public repositories or an actual user service.
const saved = new Map<string, string>();
saved.set(
  "data-source-settings",
  JSON.stringify({
    version: 0,
    state: {
      url: "https://old.test/bank",
      token: "old-token-123456789",
      space: "old-device",
      sync: { chat: true },
    },
  }),
);
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  },
});
(globalThis as any).window = new EventTarget();
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { userAgent: "Android arm64", platform: "Linux aarch64" },
});
const { useDataSourceStore: store, sourcesFingerprint } =
  await import("../src/store/dataSourceStore");
const { defaultSources } = await import("../src/utils/sourceConfig");
const { sourceTokenFor, assertSourceAvailable } =
  await import("../src/utils/dataSourceRequest");
const { fetchConfiguredIndex } = await import("../src/utils/sourceCatalog");
const { configuredRelease } = await import("../src/utils/releaseSources");
const { rawUrlCandidates, fetchRemoteText } =
  await import("../src/utils/remoteRepo");
const { hydrateSourceBank } = await import("../src/utils/dataSourceAssets");
const { checkUpdate, downloadApk, CURRENT_VERSION } = await import("../src/utils/updater");
const [major, minor, patch] = CURRENT_VERSION.split(".").map(Number);
const nextTag = "v" + [major, minor, patch + 1].join(".");
const { useUpdaterStore } = await import("../src/store/updaterStore");

assert.deepEqual(
  store.getState().sources.map((s) => s.kind),
  ["gitee", "github", "service", "service"],
  "电脑服务固定排在 GitHub、Gitee 之后的第三条",
);
assert.equal(store.getState().url, "https://old.test/bank");
assert.equal(store.getState().sync.chat, true);
store.getState().deleteSource("legacy-service");
assert.equal(store.getState().url, "");
assert.equal(store.getState().syncSourceId, null);
for (const entry of store.getState().sources)
  store.getState().deleteSource(entry.id);
await store.persist.rehydrate();
assert.deepEqual(
  store.getState().sources.map((s) => s.id),
  ["builtin-service"],
  "内置服务不可永久删除，重载后自动补回",
);
store.getState().deleteSource("builtin-service");
let requests: { url: string; auth: string | null }[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  requests.push({ url, auth: new Headers(init?.headers).get("Authorization") });
  throw new Error(`Unexpected request: ${url}`);
}) as any;
await assert.rejects(fetchConfiguredIndex("bank"), /没有启用/);
await assert.rejects(configuredRelease(), /没有启用/);
assert.deepEqual(
  rawUrlCandidates(
    "https://raw.githubusercontent.com/czixue7/Test-System/main/bank-index.json",
  ),
  [],
);
assert.equal(requests.length, 0);
console.log(
  "✓ 旧单链接迁移；删除当前同步来源停止同步；内置服务重载后自动补回，无来源时不发隐藏请求",
);

for (const entry of defaultSources()) store.getState().saveSource(entry);
for (const [id, url] of [
  ["first", "https://service.test/one"],
  ["second", "https://service.test/two"],
] as const) {
  store.getState().saveSource({
    id,
    url,
    name: id,
    kind: "service",
    enabled: true,
    token: `${id}-token-123456789`,
  });
}
store.getState().saveSource({
  id: "custom",
  name: "Other repo",
  kind: "github",
  url: "https://github.com/other/banks",
  token: "",
  enabled: true,
});
const item = {
  name: "Shared name",
  filename: "shared.json",
  sha: "a".repeat(64),
  downloadUrl: "files/shared.json",
};
assert.equal(
  store.getState().url,
  "",
  "Adding another service must not resume private sync after deleting the previous source",
);
assert.throws(
  () => assertSourceAvailable("second", "https://old.test/bank/file"),
  /超出服务范围/,
);
let githubHash = "20261020";
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  requests.push({ url, auth: new Headers(init?.headers).get("Authorization") });
  if (url.includes("/contents/")) return Response.json([]);
  if (url.endsWith("bank-index.json"))
    return Response.json({ systemBanks: [], userBanks: [{ ...item, bankId: url.includes('service.test/one') ? 'service-one-bank' : url.includes('service.test/two') ? 'service-two-bank' : url.includes('/other/banks/') ? 'other-bank' : 'default-bank' }] });
  if (url.endsWith("duty-index.json"))
    return Response.json({ systemDuties: [], userDuties: [item] });
  if (url.includes("/images/")) return new Response(new Uint8Array([1, 2, 3]));
  if (url.includes("releases"))
    return Response.json(
      url.includes("gitee")
        ? {
            releases: [
              {
                tag: { name: nextTag },
                release: {
                  description: "hash:20261020",
                  attach_files: [
                    {
                      name: "universal.apk",
                      cli_download_url: "https://gitee.test/app.apk",
                    },
                  ],
                },
              },
            ],
          }
        : [
            {
              tag_name: nextTag,
              body: `hash:${githubHash}`,
              assets: [
                {
                  name: "universal.apk",
                  browser_download_url: "https://github.test/app.apk",
                },
              ],
            },
          ],
    );
  throw new Error(`Unexpected request: ${url}`);
}) as any;
requests = [];
const banks = await fetchConfiguredIndex("bank");
assert.equal(
  banks.userBanks.length,
  4,
  "Default mirror pair deduplicates; independent repositories and services remain distinct",
);
assert.equal(new Set(banks.userBanks.map((b) => b.filename)).size, 4);
assert.equal(banks.userBanks[0].sourceId, "default-gitee");
assert.ok(
  banks.userBanks[0].mirrors?.some((mirror) => mirror.sourceId === "builtin-service"),
  "电脑服务排在第三条后，同一题库仍作为备用来源保留",
);
const duties = await fetchConfiguredIndex("duty");
// 值班表按「资源分类 + 原始文件名」跨来源去重：内置服务与各镜像返回同一份表格时只保留一条。
assert.equal(duties.userDuties.length, 1, "Same duty file from multiple mirrors must be deduplicated");
assert.equal(
  sourceTokenFor("https://service.test/two/images/1.png"),
  "second-token-123456789",
);
assert.equal(
  sourceTokenFor("https://service.test/two-other/images/1.png"),
  undefined,
);
assert.equal(sourceTokenFor("https://outside.test/file"), undefined);
const secondBank = banks.userBanks.find((b) => b.sourceId === "second")!;
const hydrated = await hydrateSourceBank(
  { questions: [{ images: ["../images/1.png"] }] },
  secondBank.downloadUrl,
);
assert.match(hydrated.questions[0].images[0], /^data:image\/png;base64,/);
assert(
  requests
    .filter((r) => r.url.startsWith("https://service.test/two/"))
    .every((r) => r.auth === "Bearer second-token-123456789"),
);
assert(
  requests
    .filter((r) => !r.url.startsWith("https://service.test/"))
    .every((r) =>
      r.url.startsWith("https://api.h2bb62d03.nyat.app:13547")
        ? r.auth === "Bearer 1234567812345678"
        : r.auth === null,
    ),
);
console.log(
  "✓ 多来源题库/值班表合并、镜像去重、同名隔离；非同步来源图片使用自己的密钥",
);

for (const id of ["first", "second", "custom"])
  store.getState().deleteSource(id);
const same = await checkUpdate();
assert.equal(same.sourceId, "default-gitee");
assert.equal(same.fallbackDownloadUrl, "https://github.test/app.apk");
githubHash = "abc";
assert.equal(
  (await configuredRelease()).fallback_assets.length,
  0,
  "Malformed build hashes cannot authorize a fallback",
);
githubHash = "20261020";
store.getState().moveSource("default-github", -1);
assert.equal(
  (await checkUpdate()).sourceId,
  "default-gitee",
  "同版本同构建时始终优先 Gitee，不受来源顺序影响",
);
store.getState().setSourceEnabled("default-gitee", false);
requests = [];
const githubOnly = await checkUpdate();
assert.equal(githubOnly.fallbackDownloadUrl, undefined);
assert(requests.every((r) => !r.url.includes("gitee")));
useUpdaterStore.setState({ updateInfo: githubOnly });
store.getState().deleteSource("default-github");
requests = [];
await useUpdaterStore.getState().startDownload();
assert.match(useUpdaterStore.getState().logs.at(-1)!, /重新检查更新/);
assert.equal(requests.length, 0);
assert.equal((await checkUpdate()).error, true);
assert.equal(requests.length, 0, "停用仓库后不再请求软件更新，也不回退到电脑服务");
console.log(
  "✓ 同版本同构建优先 Gitee，其余按版本/构建与启用顺序取源；停用/删除或换序不违背该优先规则",
);

// Deleting while an index request is pending invalidates its eventual result.
store.getState().deleteSource("builtin-service");
store.getState().saveSource({
  id: "pending",
  name: "Pending",
  kind: "service",
  url: "https://pending.test",
  token: "pending-token-123456",
  enabled: true,
});
let finish!: (response: Response) => void;
globalThis.fetch = (() =>
  new Promise<Response>((resolve) => {
    finish = resolve;
  })) as any;
const pending = fetchConfiguredIndex("bank");
store.getState().deleteSource("pending");
finish(Response.json({ systemBanks: [], userBanks: [item] }));
await assert.rejects(pending, /数据来源已修改/);

// A source removed between failed candidates must not be used for the next request.
store.getState().saveSource(defaultSources().find((s) => s.id === "builtin-service")!);
requests = [];
globalThis.fetch = (async (url: string) => {
  requests.push({ url, auth: null });
  store.getState().deleteSource("builtin-service");
  throw new Error("Offline");
}) as any;
await assert.rejects(
  fetchRemoteText(["https://one.test", "https://two.test"]),
  /数据来源已修改/,
);
assert.equal(requests.length, 1);
let nativeAttempts = 0;
(globalThis as any).window.__TAURI_INTERNALS__ = {
  transformCallback: () => 1,
  invoke: async () => {
    nativeAttempts++;
    store.getState().setSourceEnabled("default-gitee", true);
    throw new Error("Offline");
  },
};
await assert.rejects(
  downloadApk("https://one.test/app.apk", "test.apk", undefined, [
    "https://two.test/app.apk",
  ]),
  /数据来源已修改/,
);
assert.equal(nativeAttempts, 1);
delete (globalThis as any).window.__TAURI_INTERNALS__;
assert(sourcesFingerprint());
console.log("✓ 请求中修改来源丢弃旧索引，停止后续文本和安装包备用请求");

const gitee = defaultSources().find(source => source.kind === "gitee")!;
store.setState({ sources: [gitee] });
Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://127.0.0.1:1420") });
const published = { ...item, downloadUrl: `${gitee.url}/raw/main/banks/demo.json` };
const browserRequests: string[] = [];
globalThis.fetch = (async input => {
  const url = new URL(String(input));
  browserRequests.push(url.pathname);
  assert.match(url.pathname, /^\/api\/v5\/repos\//);
  assert.equal(url.searchParams.get("ref"), "main");
  return Response.json({
    encoding: "base64",
    content: Buffer.from(JSON.stringify({ systemBanks: [published], userBanks: [] })).toString("base64"),
  });
}) as typeof fetch;
const browserIndex = await fetchConfiguredIndex("bank");
assert.equal(browserIndex.systemBanks[0].name, published.name);
assert.equal(browserRequests.length, 1);
assert.match(browserRequests[0], /\/contents\/bank-index\.json$/);
Reflect.deleteProperty(globalThis, "location");

const missing = { id: "missing", kind: "service" as const, name: "旧服务台", url: "https://missing.test", token: "test-only-token", enabled: true };
const broken = { ...missing, id: "broken", name: "返回空响应的服务台", url: "https://broken.test" };
store.setState({ sources: [missing, broken] });
globalThis.fetch = (async input => String(input).startsWith(missing.url)
  ? new Response(null, { status: 404 }) : new Response(null, { status: 204 })) as typeof fetch;
await assert.rejects(fetchConfiguredIndex("duty"), /无法获取值班表索引：旧服务台（.*接口不存在.*）、返回空响应的服务台（索引格式无效）/);
console.log("✓ 浏览器通过 Gitee 文件接口读取索引；所有来源失败时保留逐源原因并处理空响应");
