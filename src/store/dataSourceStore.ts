import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  DataSourceEntry,
  builtinSources,
  defaultSources,
  validateSource,
} from "../utils/sourceConfig";
export type { DataSourceEntry, DataSourceKind } from "../utils/sourceConfig";
export type SyncKind = "banks" | "knowledge" | "summaries" | "chat" | "duty" | "config";
export type SyncFlags = Record<SyncKind, boolean>;
export type SourceAccount = {
  token: string;
  username: string;
  role: "admin" | "member";
};
interface DataSourceState {
  sources: DataSourceEntry[];
  syncSourceId: string | null;
  url: string;
  token: string;
  space: string;
  account: SourceAccount | null;
  sync: SyncFlags;
  lastSync: string;
  lastError: string;
  syncing: boolean;
  updatesEnabled: boolean;
  setUpdatesEnabled: (enabled: boolean) => void;
  setAccount: (account: SourceAccount | null) => void;
  saveSource: (entry: DataSourceEntry) => void;
  deleteSource: (id: string) => void;
  setSourceEnabled: (id: string, enabled: boolean) => void;
  moveSource: (id: string, direction: -1 | 1) => void;
  selectSyncSource: (id: string | null) => void;
  setSpace: (space: string) => void;
  configure: (url: string, token: string, space: string) => void;
  setSync: (kind: SyncKind, enabled: boolean) => void;
}
function selected(sources: DataSourceEntry[], id: string | null) {
  const entry = sources.find(
    (s) => s.id === id && s.enabled && s.kind === "service",
  );
  return {
    syncSourceId: entry?.id ?? null,
    url: entry?.url ?? "",
    token: entry?.token ?? "",
  };
}
export const useDataSourceStore = create<DataSourceState>()(
  persist(
    (set, get) => ({
      sources: defaultSources(),
      syncSourceId: null,
      url: "",
      token: "",
      space: crypto.randomUUID(),
      account: null,
      sync: { banks: false, knowledge: false, summaries: false, chat: false, duty: false, config: false },
      lastSync: "",
      lastError: "",
      syncing: false,
      updatesEnabled: true,
      setUpdatesEnabled: (updatesEnabled) => set({ updatesEnabled }),
      setAccount: (account) => set({ account }),
      saveSource: (entry) => {
        const clean = validateSource(entry);
        set((state) => {
          const sources = state.sources.some((s) => s.id === clean.id)
            ? state.sources.map((s) => (s.id === clean.id ? clean : s))
            : [...state.sources, clean];
          return {
            sources,
            ...selected(sources, state.syncSourceId),
            lastError: "",
          };
        });
      },
      deleteSource: (id) =>
        set((state) => {
          const sources = state.sources.filter((s) => s.id !== id);
          return {
            sources,
            ...selected(sources, state.syncSourceId),
            lastError: "",
          };
        }),
      setSourceEnabled: (id, enabled) =>
        set((state) => {
          const sources = state.sources.map((s) =>
            s.id === id ? { ...s, enabled } : s,
          );
          return {
            sources,
            ...selected(sources, state.syncSourceId),
            lastError: "",
          };
        }),
      moveSource: (id, direction) =>
        set((state) => {
          const sources = [...state.sources];
          const i = sources.findIndex((s) => s.id === id),
            j = i + direction;
          if (i < 0 || j < 0 || j >= sources.length) return {};
          [sources[i], sources[j]] = [sources[j], sources[i]];
          return { sources };
        }),
      selectSyncSource: (id) =>
        set((state) => ({
          ...selected(state.sources, id),
          lastSync: "",
          lastError: "",
        })),
      setSpace: (space) => {
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(space))
          throw new Error("同步空间 ID 只能包含字母、数字、下划线和短横线");
        set({ space, lastSync: "", lastError: "" });
      },
      configure: (url, token, space) => {
        if (!url) {
          const active = get().syncSourceId;
          if (active) get().setSourceEnabled(active, false);
          get().selectSyncSource(null);
          get().setSpace(space);
          return;
        }
        const current = get();
        const id =
          current.sources.find((s) => s.kind === "service" && s.url === url)
            ?.id ??
          current.syncSourceId ??
          crypto.randomUUID();
        get().saveSource({
          id,
          name: "电脑服务",
          kind: "service",
          url,
          token,
          enabled: true,
        });
        get().selectSyncSource(id);
        get().setSpace(space);
      },
      setSync: (kind, enabled) =>
        set((state) => ({ sync: { ...state.sync, [kind]: enabled } })),
    }),
    {
      name: "data-source-settings",
      version: 1,
      migrate: (saved) => saved as DataSourceState,
      partialize: (state) => ({
        sources: state.sources,
        syncSourceId: state.syncSourceId,
        space: state.space,
        account: state.account ?? null,
        sync: state.sync,
        lastSync: state.lastSync,
        updatesEnabled: state.updatesEnabled,
      }),
      merge: (saved, current) => {
        const state = (saved ?? {}) as Partial<DataSourceState>;
        const savedSources = Array.isArray(state.sources)
          ? state.sources.filter(
              (s) =>
                s &&
                typeof s.id === "string" &&
                ["gitee", "github", "service"].includes(s.kind) &&
                typeof s.url === "string",
            )
          : [...defaultSources()];
        let id = state.syncSourceId ?? null;
        if (!Array.isArray(state.sources) && state.url) {
          id = "legacy-service";
          savedSources.push({
            id,
            name: "电脑服务",
            kind: "service",
            url: state.url,
            token: state.token ?? "",
            enabled: true,
          });
        }
        // 内置来源固定补齐：旧版本存有来源列表时也要带上，用户删除后下次启动恢复。
        for (const builtin of builtinSources()) {
          if (!savedSources.some((s) => s.id === builtin.id))
            savedSources.push(builtin);
        }
        // 内置来源固定排在 GitHub、Gitee 之后的第三条：仓库来源在前，其他自定义服务往后，
        // 避免每次启动又被挪回首位，也避免被本地服务台挤到末尾。
        const builtinIds = new Set(builtinSources().map((s) => s.id));
        const isRepo = (s: DataSourceEntry) => !builtinIds.has(s.id) && (s.kind === "gitee" || s.kind === "github");
        const sources = [
          ...savedSources.filter(isRepo),
          ...savedSources.filter((s) => builtinIds.has(s.id)),
          ...savedSources.filter((s) => !isRepo(s) && !builtinIds.has(s.id)),
        ];
        return {
          ...current,
          ...state,
          syncing: false,
          lastError: "",
          updatesEnabled: typeof state.updatesEnabled === "boolean" ? state.updatesEnabled : true,
          sources,
          ...selected(sources, id),
          account: state.account && typeof state.account.token === "string" ? state.account : null,
          sync: { ...current.sync, ...state.sync },
        };
      },
    },
  ),
);
export function enabledSources(): DataSourceEntry[] {
  return useDataSourceStore.getState().sources.filter((s) => s.enabled);
}
export function sourcesFingerprint(): string {
  return JSON.stringify(enabledSources());
}
export function updateSourcesFingerprint(): string {
  return JSON.stringify({ enabled: useDataSourceStore.getState().updatesEnabled, sources: enabledSources() });
}
