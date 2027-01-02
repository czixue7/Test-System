import { continueDutyRoles } from './dutyForecast';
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

export const drillKey = (item: DutyDrill) => `drill/${item.date}/${item.group}`;
export const roleKey = (item: DutyRoleAssignment) =>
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

export const shiftKey = (shift: DutyShift) => `shift/${shift.date}`;

export function applyRoleOperation(
  current: DutyAnnotation, before: DutyAnnotation, after: DutyAnnotation,
): DutyAnnotation {
  if (!current || !before || !after || Array.isArray(current) || Array.isArray(before) || Array.isArray(after)) return after;
  const postKey = (post: DutyRoleAssignment['posts'][number]) => post.name || `\0${post.person}`;
  const beforePosts = groupItems(before.posts, postKey);
  const afterPosts = groupItems(after.posts, postKey);
  const changed = new Set([...beforePosts.keys(), ...afterPosts.keys()].filter(key =>
    comparablePosts(beforePosts.get(key)) !== comparablePosts(afterPosts.get(key)),
  ));
  return {
    ...current,
    ...(after.manualFields ? { manualFields: [...new Set([...(current.manualFields ?? []), ...after.manualFields])] } : {}),
    leader: before.leader === after.leader ? current.leader : after.leader,
    leaderLabel: before.leaderLabel === after.leaderLabel ? current.leaderLabel : after.leaderLabel,
    shiftType: before.shiftType === after.shiftType ? current.shiftType : after.shiftType,
    posts: [
      ...current.posts.filter(post => !changed.has(postKey(post))),
      ...after.posts.filter(post => changed.has(postKey(post))),
    ],
  };
}

function comparablePosts(posts: DutyRoleAssignment['posts'] = []) {
  return JSON.stringify(posts.map(post => canonicalJson(post)).sort());
}

function referenceRow(duty: DutySchedule, key: string): DutyAnnotation {
  if (key.startsWith('role/')) return (duty.sourceRoles ?? duty.roles ?? []).find(row => roleKey(row) === key) ?? null;
  if (key.startsWith('drill/')) return (duty.sourceDrills ?? duty.drills ?? []).filter(row => drillKey(row) === key);
  return duty.shifts.filter(row => shiftKey(row) === key);
}

function applyRows<T>(
  base: T[], values: Map<string, DutyAnnotation>, prefix: string, key: (row: T) => string,
): T[] {
  const patches = [...values].filter(([id]) => id.startsWith(prefix));
  if (!patches.length) return base;
  const changed = new Set(patches.map(([id]) => id));
  const replacement = patches.flatMap(([, value]) => value == null ? [] : value as T | T[]);
  return [...base.filter(row => !changed.has(key(row))), ...replacement];
}

function effectiveEntries(state: SharedDutyState, duty?: DutySchedule) {
  const entries = new Map(Object.entries(state.snapshot?.entries ?? {}));
  for (const batch of state.pending) {
    for (const [key, change] of Object.entries(batch.changes)) {
      const entry = entries.get(key);
      const base = entry ? entry.value : duty ? referenceRow(duty, key) : change.before;
      const value = key.startsWith('role/') && change.before !== undefined && base !== undefined
        ? applyRoleOperation(base, change.before, change.value) : change.value;
      entries.set(key, { version: batch.id, value });
    }
  }
  return entries;
}

export function dutyWithSharedAnnotations(duty: DutySchedule): DutySchedule {
  const shared = duty.sharedAnnotations;
  // 旧缓存的班次可能长于岗位表。先用底表补齐，再覆盖人工记录，避免改单重置后续轮次。
  const base = duty.sourceRoles ?? duty.roles ?? [];
  const extra = continueDutyRoles(base, duty.shifts);
  if (extra.length) {
    const sourceRoles = [...base, ...extra];
    const existing = new Set((duty.roles ?? []).map(roleKey));
    const missing = extra.filter(row => !existing.has(roleKey(row)) && !duty.localDutyEdits?.[roleKey(row)]);
    duty = { ...duty, sourceRoles, roles: [...(duty.roles ?? []), ...missing] };
  }
  if (!shared) return duty;
  const values = new Map([...effectiveEntries(shared, duty)].map(([key, entry]) => [key, entry.value]));
  return {
    ...duty,
    drills: applyRows(duty.sourceDrills ?? duty.drills ?? [], values, 'drill/', drillKey),
    roles: applyRows(duty.sourceRoles ?? duty.roles ?? [], values, 'role/', roleKey),
    shifts: applyRows(duty.shifts, values, 'shift/', shiftKey),
  };
}

function differences<T extends DutyAnnotation>(
  previous: Map<string, T>, next: Map<string, T>,
  changes: Map<string, { before: DutyAnnotation; value: DutyAnnotation }>, empty: DutyAnnotation = null,
) {
  for (const key of new Set([...previous.keys(), ...next.keys()])) {
    const before = previous.get(key) ?? empty;
    const value = next.get(key) ?? empty;
    if (before !== value && canonicalJson(before) !== canonicalJson(value)) changes.set(key, { before, value });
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

export function editedRows(current: DutySchedule, updates: Partial<DutySchedule>) {
  const changes = new Map<string, { before: DutyAnnotation; value: DutyAnnotation }>();
  if ('drills' in updates) differences(
    groupItems(current.drills ?? [], drillKey), groupItems(updates.drills ?? [], drillKey), changes,
  );
  if ('roles' in updates) differences(
    new Map((current.roles ?? []).map(item => [roleKey(item), item])),
    new Map((updates.roles ?? []).map(item => [roleKey(item), item])), changes,
  );
  if (updates.shifts) differences(groupItems(current.shifts, shiftKey), groupItems(updates.shifts, shiftKey), changes, []);
  return changes;
}

function localEditsOf(duty: DutySchedule) {
  if (duty.localDutyEdits) return duty.localDutyEdits;
  if (duty.sourceFilename || !duty.locallyEdited) return undefined;
  // 旧本地表只能和导入时保存的同一份底表比对，不能拿新版发布表猜测用户的编辑。
  return Object.fromEntries(editedRows({
    ...duty, drills: duty.sourceDrills, roles: duty.sourceRoles,
  }, {
    ...(duty.sourceDrills ? { drills: duty.drills } : {}),
    ...(duty.sourceRoles ? { roles: duty.roles } : {}),
  }));
}

export function recordLocalDutyEdits(duty: DutySchedule, updates: Partial<DutySchedule>, basis = duty) {
  const changes = editedRows(basis, updates);
  if (!changes.size) return duty.localDutyEdits;
  const edits = { ...localEditsOf(duty) };
  for (const [key, change] of changes) {
    const before = edits[key] ? edits[key].before : change.before;
    if (canonicalJson(before) === canonicalJson(change.value)) delete edits[key];
    else edits[key] = { before, value: change.value };
  }
  return edits;
}

export function preserveSharedAnnotations(duty: DutySchedule, filename: string, snapshot?: SharedDutySnapshot) {
  if (!sharedDutyReference(filename)) return duty.sharedAnnotations;
  if (duty.sharedAnnotations) return duty.sharedAnnotations;
  const shared: SharedDutyState = { snapshot, pending: [] };
  const changes = new Map(Object.entries(localEditsOf(duty) ?? {}).map(([key, edit]) => [key, edit.value]));
  const batch = batchFor(changes, shared);
  return batch ? { ...shared, pending: splitBatches(batch, 200) } : shared;
}

export function queueSharedAnnotations(
  duty: DutySchedule, updates: Partial<DutySchedule>, shared: SharedDutyState, basis?: DutySchedule,
) {
  const current = basis ?? dutyWithSharedAnnotations({ ...duty, sharedAnnotations: shared });
  const edits = editedRows(current, updates);
  const batch = batchFor(new Map([...edits].map(([key, edit]) => [key, edit.value])),
    basis ? basis.sharedAnnotations ?? { pending: [] } : shared);
  if (batch) for (const [key, edit] of edits) {
    const entry = shared.snapshot?.entries[key];
    batch.changes[key].before = edit.before;
    batch.changes[key].reference = entry ? entry.value : referenceRow(duty, key);
  }
  return batch ? { ...shared, pending: [...shared.pending, batch] } : shared;
}
