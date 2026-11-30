import type {
  DutyAnnotation, DutyDrill, DutyRoleAssignment, DutySchedule, DutyShift, SharedDutyBatch, SharedDutySnapshot, SharedDutyState,
} from '../types';
import { canonicalJson } from './dataSyncMerge';

export function sharedDutyReference(filename?: string) {
  const match = filename?.match(/^service:([^:]+):([A-Za-z0-9_-]+)\/(.+)$/);
  if (!match) return undefined;
  try {
    const [, base, mount, relative] = match;
    return {
      base: decodeURIComponent(base),
      resource: [mount, ...relative.split('/').map(encodeURIComponent)].join('/'),
    };
  } catch {
    return undefined;
  }
}

/** Rebase queued edits only where a rollback left no competing update. */
export function rebaseDutyAfterRollback(shared: SharedDutyState, snapshot: SharedDutySnapshot) {
  const previous = shared.snapshot;
  if (!previous || snapshot.revision > previous.revision) return shared.pending;
  return shared.pending.map(batch => {
    if (batch.submitted) return batch;
    let changed = false;
    const changes = Object.fromEntries(Object.entries(batch.changes).map(([key, change]) => {
      const before = previous.entries[key];
      const remote = snapshot.entries[key];
      const expected = remote?.version ?? null;
      if (change.expected === expected || change.expected !== (before?.version ?? null)
        || (remote && (!before || canonicalJson(remote.value) !== canonicalJson(before.value)))) {
        return [key, change];
      }
      changed = true;
      return [key, { ...change, expected }];
    }));
    return changed ? { ...batch, changes } : batch;
  });
}

const drillKey = (item: DutyDrill) => `drill/${item.date}/${item.group}`;
const roleKey = (item: DutyRoleAssignment) =>
  `role/${item.date}/${item.group}/${item.shiftType === 'night' ? 'night' : 'white'}`;

function groupItems<T>(items: T[], identity: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = identity(item);
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

const shiftKey = (shift: DutyShift) => `shift/${shift.date}`;

function applyRows<T>(
  base: T[], values: Map<string, DutyAnnotation>, prefix: string, key: (row: T) => string,
): T[] {
  const patches = [...values].filter(([id]) => id.startsWith(prefix));
  if (!patches.length) return base;
  const changed = new Set(patches.map(([id]) => id));
  const replacement = patches.flatMap(([, value]) => value == null ? [] : value as T | T[]);
  return [...base.filter(row => !changed.has(key(row))), ...replacement];
}

function effectiveEntries(state: SharedDutyState) {
  const entries = new Map(Object.entries(state.snapshot?.entries ?? {}));
  for (const batch of state.pending) {
    for (const [key, change] of Object.entries(batch.changes)) {
      entries.set(key, { version: batch.id, value: change.value });
    }
  }
  return entries;
}

export function dutyWithSharedAnnotations(duty: DutySchedule): DutySchedule {
  const shared = duty.sharedAnnotations;
  if (!shared) return duty;
  const values = new Map([...effectiveEntries(shared)].map(([key, entry]) => [key, entry.value]));
  return {
    ...duty,
    drills: applyRows(duty.sourceDrills ?? duty.drills ?? [], values, 'drill/', drillKey),
    roles: applyRows(duty.sourceRoles ?? duty.roles ?? [], values, 'role/', roleKey),
    shifts: applyRows(duty.shifts, values, 'shift/', shiftKey),
  };
}

function differences<T extends DutyAnnotation>(
  previous: Map<string, T>, next: Map<string, T>, changes: Map<string, DutyAnnotation>, empty: DutyAnnotation = null,
) {
  for (const key of new Set([...previous.keys(), ...next.keys()])) {
    const before = previous.get(key);
    const after = next.get(key);
    if (before !== after && canonicalJson(before) !== canonicalJson(after)) changes.set(key, after ?? empty);
  }
}

function batchFor(changes: Map<string, DutyAnnotation>, state: SharedDutyState): SharedDutyBatch | undefined {
  if (changes.size === 0) return undefined;
  const current = effectiveEntries(state);
  return {
    id: crypto.randomUUID(),
    changes: Object.fromEntries([...changes].map(([key, value]) => [
      key, { value, expected: current.get(key)?.version ?? null },
    ])),
  };
}

/**
 * 把一批修改拆成多批，保证单次提交不超服务台容量。
 * id 沿用「原 id + 序号」：服务台用 id 做重复提交去重，
 * 拆出的每批都必须稳定可复现，重试时才能命中同一条记录。
 */
export function splitBatches(batch: SharedDutyBatch, size: number): SharedDutyBatch[] {
  const entries = Object.entries(batch.changes);
  if (entries.length <= size) return [batch];
  const batches: SharedDutyBatch[] = [];
  for (let index = 0; index < entries.length; index += size) {
    batches.push({
      id: `${batch.id}-${index / size + 1}`,
      changes: Object.fromEntries(entries.slice(index, index + size)),
    });
  }
  return batches;
}

/**
 * 首次绑定发布表时，把本地表格与发布版本的差异整理成待提交修改。
 * 这里没有「上次发布基准」，三类内容都要比对；否则本地在绑定前做的改动
 * 既不会出现在待提交队列，也会在下次自动更新时被发布版本直接覆盖。
 * 班次每次都重新生成 id，比对时先去掉 id，避免仅 id 不同就判为改动。
 */
export function diffAgainstPublished(
  local: Pick<DutySchedule, 'drills' | 'roles' | 'shifts'>,
  published: Pick<DutySchedule, 'drills' | 'roles' | 'shifts'>,
  snapshot?: SharedDutySnapshot,
): SharedDutyState {
  const changes = new Map<string, DutyAnnotation>();
  differences(groupItems(published.drills ?? [], drillKey), groupItems(local.drills ?? [], drillKey), changes);
  differences(
    new Map((published.roles ?? []).map(item => [roleKey(item), item])),
    new Map((local.roles ?? []).map(item => [roleKey(item), item])), changes,
  );
  const stripIds = (rows: DutyShift[]) =>
    groupItems(rows.map(({ id: _id, ...rest }) => rest as DutyShift), shiftKey);
  const before = stripIds(published.shifts ?? []);
  const after = stripIds(local.shifts ?? []);
  const values = groupItems(local.shifts ?? [], shiftKey);
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    // 比较时两边都去掉 id（解析时会重新生成），保存的修改值仍保留本地行的完整内容。
    if (canonicalJson(before.get(key)) !== canonicalJson(after.get(key))) {
      changes.set(key, values.get(key) ?? []);
    }
  }
  const batch = batchFor(changes, { snapshot, pending: [] });
  return { snapshot, pending: batch ? splitBatches(batch, 200) : [] };
}

export function initialSharedAnnotations(duty: DutySchedule): SharedDutyState {
  const shared: SharedDutyState = { pending: [] };
  if (!duty.locallyEdited) return shared;
  const changes = new Map<string, DutyAnnotation>();
  if (duty.sourceDrills) differences(
    groupItems(duty.sourceDrills, drillKey), groupItems(duty.drills ?? [], drillKey), changes,
  );
  if (duty.sourceRoles) differences(
    new Map(duty.sourceRoles.map(item => [roleKey(item), item])),
    new Map((duty.roles ?? []).map(item => [roleKey(item), item])), changes,
  );
  const swappedDates = new Set(duty.shifts.filter(shift => shift.originDate || shift.originGroup)
    .flatMap(shift => [shift.date, shift.originDate]).filter((date): date is string => !!date));
  if (swappedDates.size) {
    for (const [key, shifts] of groupItems(duty.shifts, shiftKey)) {
      if (swappedDates.has(shifts[0].date)) changes.set(key, shifts);
    }
  }
  const batch = batchFor(changes, shared);
  return batch ? { pending: [batch] } : shared;
}

export function preserveSharedAnnotations(duty: DutySchedule, filename: string) {
  return duty.sharedAnnotations ?? (duty.locallyEdited && sharedDutyReference(filename)
    ? initialSharedAnnotations(duty) : undefined);
}

export function queueSharedAnnotations(
  duty: DutySchedule, updates: Partial<DutySchedule>, shared: SharedDutyState, basis?: DutySchedule,
) {
  const current = basis ?? dutyWithSharedAnnotations({ ...duty, sharedAnnotations: shared });
  const changes = new Map<string, DutyAnnotation>();
  if ('drills' in updates) differences(
    groupItems(current.drills ?? [], drillKey), groupItems(updates.drills ?? [], drillKey), changes,
  );
  if ('roles' in updates) differences(
    new Map((current.roles ?? []).map(item => [roleKey(item), item])),
    new Map((updates.roles ?? []).map(item => [roleKey(item), item])), changes,
  );
  if (updates.shifts) differences(groupItems(current.shifts, shiftKey), groupItems(updates.shifts, shiftKey), changes, []);
  const batch = batchFor(changes, basis ? basis.sharedAnnotations ?? { pending: [] } : shared);
  return batch ? { ...shared, pending: [...shared.pending, batch] } : shared;
}
