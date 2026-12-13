import type { DutyAnnotation, DutyRolePostKind, DutySchedule, DutyShiftType } from '../types';
import { dutyPostKind, postLabel } from './dutyRoleEdits';
import { applyRoleOperation } from './sharedDutyAnnotations';
import { publishedApprovalValue } from './dutyApprovalOriginal';

const shiftLabel: Record<DutyShiftType, string> = {
  morning: '早班', noon: '中班', night: '夜班', allday: '全天',
};

const postKindLabel: Record<DutyRolePostKind, string> = {
  patrol: '巡检', cleaning: '保洁', report: '做表', rest: '轮休',
};

function displayLine(label: string, value: string, context = '') {
  return {
    label: [context, label].filter(Boolean).join(' · '),
    value,
    field: JSON.stringify([context, label]),
    match: JSON.stringify([context, label, value]),
  };
}

export function annotationLines(value: DutyAnnotation | undefined) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    const posts = value.posts.map(post => {
      const name = postLabel(post.name);
      const kind = postKindLabel[post.kind ?? dutyPostKind(name)];
      const label = name ? (kind && !name.includes(kind) ? `${name}（${kind}）` : name) : '未分配岗位';
      return displayLine(label, post.person);
    });
    return [
      ...(value.leader || value.leaderLabel ? [displayLine(value.leaderLabel || '值班长', value.leader || '空缺')] : []),
      ...posts,
    ];
  }
  return value.flatMap(row => {
    if ('name' in row) return [displayLine('演练', row.name)];
    const times = [row.startTime, row.endTime].filter(Boolean).join('–');
    const origin = [row.originDate, row.originGroup ? `${row.originGroup} 班` : ''].filter(Boolean).join(' ');
    const context = [shiftLabel[row.shiftType], row.group ? `${row.group} 班` : '长白班'].join(' · ');
    return [
      displayLine('班次', context),
      ...(times ? [displayLine('时段', times, context)] : []),
      ...(row.personInCharge ? [displayLine('负责人', row.personInCharge, context)] : []),
      ...(row.tasks ?? []).filter(Boolean).map(task => displayLine('任务', task, context)),
      ...(row.notes ? [displayLine('备注', row.notes, context)] : []),
      ...(origin ? [displayLine('换班来源', origin, context)] : []),
    ];
  });
}

function changedLines(lines: ReturnType<typeof annotationLines>, other: ReturnType<typeof annotationLines>) {
  const remaining = new Map<string, number>();
  for (const { match } of other) remaining.set(match, (remaining.get(match) ?? 0) + 1);
  return lines.filter(({ match }) => {
    const count = remaining.get(match);
    if (!count) return true;
    remaining.set(match, count - 1);
    return false;
  });
}

export function approvalDifferences(before: ReturnType<typeof annotationLines>, after: ReturnType<typeof annotationLines>) {
  const fields = new Map<string, { label: string; removed: string[]; added: string[] }>();
  const removed = changedLines(before, after);
  const added = changedLines(after, before);
  for (const [side, lines] of [['removed', removed], ['added', added]] as const) {
    for (const line of lines) {
      let field = fields.get(line.field);
      if (!field) {
        field = { label: line.label, removed: [], added: [] };
        fields.set(line.field, field);
      }
      field[side].push(line.value);
    }
  }
  // 同名岗位有多人时，只有唯一的前后值可以直接配对。
  return [...fields.values()].flatMap(({ label, removed, added }): { label: string; from?: string; to?: string }[] =>
    removed.length === 1 && added.length === 1
      ? [{ label, from: removed[0], to: added[0] }]
      : [
          ...removed.map(from => ({ label, from })),
          ...added.map(to => ({ label, to })),
        ],
  );
}

export function hasApprovalEffect(key: string, live: DutyAnnotation | undefined, after: DutyAnnotation, before?: DutyAnnotation) {
  if (live === undefined) return true;
  const effects = key.startsWith('role/') && before !== undefined ? applyRoleOperation(live, before, after) : after;
  return approvalDifferences(annotationLines(live), annotationLines(effects)).length > 0;
}

export function countPendingDutyApprovals(duty?: DutySchedule) {
  const shared = duty?.sharedAnnotations;
  if (!duty || !shared) return 0;
  const published = {
    roles: duty.sourceRoles ?? duty.roles,
    drills: duty.sourceDrills ?? duty.drills,
    shifts: duty.shifts,
  };
  let count = 0;
  for (const batch of shared.pending) {
    if (!batch.submitted) continue;
    for (const [key, change] of Object.entries(batch.changes)) {
      const entry = shared.snapshot?.entries[key];
      const live = entry ? entry.value : shared.snapshot ? publishedApprovalValue(published, key) : undefined;
      if (hasApprovalEffect(key, live, change.value, change.before)) count++;
    }
  }
  return count;
}
