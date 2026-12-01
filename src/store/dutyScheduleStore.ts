import { create } from 'zustand';
import { DutySchedule, SharedDutySnapshot, SharedDutyState } from '../types';
import { getStoreValue, setStoreValue } from '../utils/tauriStore';
import { diffAgainstPublished, initialSharedAnnotations, queueSharedAnnotations, rebaseDutyAfterRollback, sharedDutyReference } from '../utils/sharedDutyAnnotations';
import { canonicalJson } from '../utils/dataSyncMerge';
import { DUTY_PARSER_VERSION } from '../utils/dutyParsers/types';

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substr(2);
}

interface DutyScheduleState {
  duties: DutySchedule[];
  isLoaded: boolean;
  loadDuties: () => Promise<void>;
  importDuty: (duty: Omit<DutySchedule, 'id' | 'createdAt' | 'updatedAt'>) => string;
  importDutyWithSha: (
    duty: Omit<DutySchedule, 'id' | 'createdAt' | 'updatedAt'>,
    sha: string,
    filename: string
  ) => string;
  updateDuty: (id: string, updates: Partial<DutySchedule>, basis?: DutySchedule) => void;
  /** 把未绑定来源的本地值班表绑定到云端同名发布表，并把两边差异作为待提交修改 */
  bindDutyToSource: (
    id: string,
    patch: Pick<DutySchedule, 'sourceFilename' | 'sourceType' | 'sourceSha' | 'sourceDrills' | 'sourceRoles' | 'parsedVersion'>,
    published: Pick<DutySchedule, 'drills' | 'roles' | 'shifts'>,
    snapshot?: SharedDutySnapshot
  ) => void;
  /** 标记某批修改已提交管理员审核，后续轮询不再重发 */
  markSharedDutyApproval: (id: string, batchId: string, approvalId: string) => void;
  /** 用最新待审列表清理已批复的批次：批复后不再出现在队列里的批次从待提交中移除 */
  syncSharedDutyApprovals: (id: string, activeIds: string[]) => void;
  receiveSharedDuty: (id: string, filename: string, snapshot: SharedDutySnapshot, batch?: { id: string; conflict: boolean }, read?: { basis?: SharedDutySnapshot }) => void;
  setSharedDutyError: (id: string, filename: string, error: string) => void;
  resolveSharedDutyConflict: (id: string, keepLocal: boolean) => void;
  /** 应用发布源的新版本：保存新数据，并以发布版本作为后续标注比对基准 */
  applyRemoteDuty: (
    id: string,
    updates: Partial<DutySchedule>,
    sha: string,
    published: Pick<DutySchedule, 'drills' | 'roles'>
  ) => void;
  deleteDuty: (id: string) => void;
  getDuty: (id: string) => DutySchedule | undefined;
}

const DUTY_STORAGE_KEY = 'duty-schedules';

const saveDuties = async (duties: DutySchedule[]) => {
  await setStoreValue(DUTY_STORAGE_KEY, duties);
};

function readLegacyDuties(): DutySchedule[] {
  try {
    const previous = JSON.parse(localStorage.getItem(DUTY_STORAGE_KEY) ?? 'null');
    return Array.isArray(previous?.state?.duties) ? previous.state.duties : [];
  } catch {
    return [];
  }
}

export const useDutyScheduleStore = create<DutyScheduleState>()(
    (set, get) => ({
      duties: [],
      isLoaded: false,

      loadDuties: async () => {
        // 一份表只走同一套持久化，避免重复占用 WebView 缓存。
        const loaded = await getStoreValue<DutySchedule[] | null>(DUTY_STORAGE_KEY, null);
        const duties = loaded ?? readLegacyDuties();
        if (loaded === null && duties.length) await saveDuties(duties);
        set({ duties, isLoaded: true });
      },

      importDuty: (dutyData) => {
        const id = generateId();
        const now = new Date().toISOString();
        const newDuty: DutySchedule = {
          ...dutyData,
          sourceDrills: dutyData.drills ?? [],
          sourceRoles: dutyData.roles ?? [],
          parsedVersion: DUTY_PARSER_VERSION,
          id,
          createdAt: now,
          updatedAt: now
        };
        set((state) => {
          const newDuties = [...state.duties, newDuty];
          saveDuties(newDuties);
          return { duties: newDuties };
        });
        return id;
      },

      importDutyWithSha: (dutyData, sha, filename) => {
        const id = generateId();
        const now = new Date().toISOString();
        const newDuty: DutySchedule = {
          ...dutyData,
          id,
          sourceSha: sha,
          sourceFilename: filename,
          sourceDrills: dutyData.drills,
          sourceRoles: dutyData.roles,
          parsedVersion: DUTY_PARSER_VERSION,
          createdAt: now,
          updatedAt: now
        };
        set((state) => {
          const newDuties = [...state.duties, newDuty];
          saveDuties(newDuties);
          return { duties: newDuties };
        });
        return id;
      },

      updateDuty: (id, updates, basis) => {
        set((state) => {
          const newDuties = state.duties.map((d) => {
            if (d.id !== id) return d;
            if (sharedDutyReference(d.sourceFilename) && ['drills', 'roles', 'shifts'].some(key => key in updates)) {
              const shared = d.sharedAnnotations ?? initialSharedAnnotations(d);
              const next = queueSharedAnnotations(d, updates, shared, basis);
              const { drills: _drills, roles: _roles, shifts: _shifts, ...metadata } = updates;
              return next === d.sharedAnnotations && !Object.keys(metadata).length ? d
                : { ...d, ...metadata, sharedAnnotations: next, updatedAt: new Date().toISOString() };
            }
            return { ...d, ...updates, locallyEdited: true, updatedAt: new Date().toISOString() };
          });
          saveDuties(newDuties);
          return { duties: newDuties };
        });
      },

      bindDutyToSource: (id, patch, published, snapshot) => {
        set((state) => {
          const newDuties = state.duties.map((d) => {
            if (d.id !== id) return d;
            // 基准换成发布版本；本地表格（绑定前的数据）与发布版不一致的行全部转为待提交修改。
            const shared = diffAgainstPublished(
              { drills: d.drills ?? d.sourceDrills ?? [], roles: d.roles ?? d.sourceRoles ?? [], shifts: d.shifts },
              published,
              snapshot,
            );
            return {
              ...d,
              ...patch,
              sharedAnnotations: shared,
              locallyEdited: shared.pending.length > 0,
              updatedAt: new Date().toISOString(),
            };
          });
          saveDuties(newDuties);
          return { duties: newDuties };
        });
      },

      markSharedDutyApproval: (id, batchId, approvalId) => {
        const duty = get().getDuty(id);
        if (!duty?.sourceFilename) return;
        updateShared(id, duty.sourceFilename, (_d, shared) => {
          if (!shared) return shared;
          const pending = shared.pending.map((batch) =>
            batch.id === batchId ? { ...batch, submitted: approvalId } : batch,
          );
          return { ...shared, pending, error: undefined };
        });
      },

      syncSharedDutyApprovals: (id, activeIds) => {
        const duty = get().getDuty(id);
        if (!duty?.sourceFilename) return;
        updateShared(id, duty.sourceFilename, (_d, shared) => {
          if (!shared) return shared;
          // 已提交的批次一旦不在待审列表里，说明管理员已批复，本地不再保留。
          const pending = shared.pending.filter((batch) => !batch.submitted || activeIds.includes(batch.submitted));
          if (pending.length === shared.pending.length) return shared;
          return { ...shared, pending };
        });
      },

      receiveSharedDuty: (id, filename, snapshot, batch, read) => {
        updateShared(id, filename, (d, current) => {
          const shared = current ?? initialSharedAnnotations(d);
          if (read && read.basis !== shared.snapshot) return current;
          const replace = !shared.snapshot || snapshot.revision > shared.snapshot.revision
            || (read && canonicalJson(snapshot) !== canonicalJson(shared.snapshot));
          const nextSnapshot = replace ? snapshot : shared.snapshot;
          const rollback = replace && shared.snapshot && snapshot.revision <= shared.snapshot.revision;
          const rebased = rollback ? rebaseDutyAfterRollback(shared, snapshot) : shared.pending;
          // 管理员批复时用 `approve-{审批单 ID}` 作为版本号写入，据此丢弃已批复的批次。
          // 未登录提交查不到待审队列，只能靠这种方式撤销「待通过」提示；
          // 批复即整单结束，未通过的条目按管理员驳回处理，不再保留。
          let decided = rebased;
          if (rebased.some((item) => item.submitted)) {
            const settled = rebased.filter((item) => !item.submitted
              || !Object.keys(item.changes).some((key) =>
                snapshot.entries[key]?.version === `approve-${item.submitted}`));
            if (settled.length !== rebased.length) decided = settled;
          }
          // 按批次 id 移除，而不是假定提交的一定是第一项：前面可能已有提交待审的批次。
          const finished = batch ? decided.find((item) => item.id === batch.id) : undefined;
          const pending = finished && !batch!.conflict
            ? decided.filter((item) => item.id !== batch!.id)
            : decided;
          const conflict = finished ? batch!.conflict : rollback ? false : shared.conflict;
          if (current && nextSnapshot === shared.snapshot && pending === shared.pending && conflict === shared.conflict && !shared.error) return current;
          return { snapshot: nextSnapshot, pending, conflict };
        });
      },

      setSharedDutyError: (id, filename, error) => {
        updateShared(id, filename, (_d, shared) => {
          if (shared?.error === error) return shared;
          // Keep any offline edits even when the endpoint cannot be reached yet.
          return { ...(shared ?? { pending: [] }), error };
        });
      },

      resolveSharedDutyConflict: (id, keepLocal) => {
        const duty = get().getDuty(id);
        if (!duty?.sourceFilename) return;
        updateShared(id, duty.sourceFilename, (_d, shared) => {
          if (!shared?.conflict || !shared.snapshot) return shared;
          const index = shared.pending.findIndex((item) => !item.submitted);
          if (index < 0) return shared;
          const first = shared.pending[index];
          const expected = (key: string) => shared.snapshot!.entries[key]?.version ?? null;
          const pending = keepLocal
            ? shared.pending.map((item, i) => i === index ? { ...first, changes: Object.fromEntries(
                Object.entries(first.changes).map(([key, change]) => [key, { ...change, expected: expected(key) }]),
              ) } : item)
            : shared.pending.filter((_, i) => i !== index);
          return { ...shared, pending, conflict: false, error: undefined };
        });
      },

      applyRemoteDuty: (id, updates, sha, published) => {
        set((state) => {
          const newDuties = state.duties.map((d) =>
            d.id === id
              ? {
                  ...d,
                  ...updates,
                  sourceSha: sha,
                  sourceDrills: published.drills,
                  sourceRoles: published.roles,
                  updatedAt: new Date().toISOString()
                }
              : d
          );
          saveDuties(newDuties);
          return { duties: newDuties };
        });
      },

      deleteDuty: (id) => {
        set((state) => {
          const newDuties = state.duties.filter((d) => d.id !== id);
          saveDuties(newDuties);
          return { duties: newDuties };
        });
      },

      getDuty: (id) => get().duties.find((d) => d.id === id)
    }),
);

function updateShared(
  id: string,
  filename: string,
  update: (duty: DutySchedule, state?: SharedDutyState) => SharedDutyState | undefined,
) {
  const state = useDutyScheduleStore.getState();
  const duty = state.getDuty(id);
  if (!duty || duty.sourceFilename !== filename) return;
  const shared = update(duty, duty.sharedAnnotations ?? initialSharedAnnotations(duty));
  if (!shared || shared === duty.sharedAnnotations) return;
  const duties = state.duties.map(item => item.id === id ? { ...item, sharedAnnotations: shared } : item);
  useDutyScheduleStore.setState({ duties });
  void saveDuties(duties);
}
