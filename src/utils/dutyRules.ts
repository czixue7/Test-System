import type { DutyRuleDrill, DutyRuleRoster, DutyRuleRotation, DutyRuleTag, DutyRuleZone, DutyRules } from '../types';

export type DutyRulesPayload = { revision: number; rules: DutyRules; updatedAt: number };

export const emptyDutyRules = (): DutyRules => ({
  schema: 1,
  zones: [],
  shifts: { white: [], night: [] },
  drills: [],
  roster: [],
  rotation: { anchorDate: '', groupOrder: [], leaders: { white: [], night: [] }, posts: { white: [], night: [] }, assignees: { white: {}, night: {} }, patrolGroups: [] },
  updatedAt: 0,
});

export const newDutyRuleId = () =>
  `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** 单个标签名单：同一轮多人用 /（或分号）分组，组内姓名用顿号或逗号分隔。 */
export function formatAssigneeList(list: string[] = []) {
  return list.join(' / ');
}

export function parseAssigneeList(value: string) {
  return value
    .split(/[\/／;；]/)
    .map(group => group.split(/[,，、]/).map(name => name.trim()).filter(Boolean))
    .filter(group => group.length > 0)
    .map(group => group.join('、'));
}

// 巡检分配默认按楼层顺序：柴发 → 一层 → 二层 → 三层 → 四层 → 五层 → 屋面，其余区域排在后面。
const FLOOR_ORDER = ['柴发', '一层', '二层', '三层', '四层', '五层', '屋面'];
const FLOOR_RANK = new Map(FLOOR_ORDER.map((name, index) => [name, index === FLOOR_ORDER.length - 1 ? 100 : index]));
const CHINESE_FLOOR: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

export function floorRank(name: string): number | undefined {
  // 仅识别「整层」展示前缀；(左)/(右) 是楼层下的分支，不参与楼层层级判定。
  const label = name.trim().replace(/^[(（]整层[)）]\s*/, '');
  const known = FLOOR_RANK.get(label);
  if (known !== undefined) return known;
  const match = /^(\d+|[一二三四五六七八九十])层$/.exec(label);
  if (!match) return undefined;
  const value = /^\d+$/.test(match[1]) ? Number(match[1]) : CHINESE_FLOOR[match[1]];
  return value > 0 && value < 100 ? value : undefined;
}

/** 在当前节点和原上级之间插入一层，保留原节点的 ID、权重和子树。 */
export function insertParentZone(zones: DutyRuleZone[], childId: string, parent: DutyRuleZone) {
  const index = zones.findIndex(zone => zone.id === childId);
  if (index < 0 || zones.some(zone => zone.id === parent.id)) return zones;
  const child = zones[index];
  const next = zones.slice();
  next.splice(index, 1, { ...parent, parentId: child.parentId }, { ...child, parentId: parent.id });
  return next;
}

/** 把服务端返回的（可能缺字段的）规则补齐成可直接编辑的结构。 */
export function normalizeDutyRules(rules?: Partial<DutyRules> | null): DutyRules {
  const base = emptyDutyRules();
  if (!rules || typeof rules !== 'object') return base;
  const rotation: Partial<DutyRuleRotation> = rules.rotation ?? {};
  return {
    schema: 1,
    tagLibrary: rules.tagLibrary?.map(tag => ({ ...tag })),
    zones: (rules.zones ?? []).map(zone => ({ ...zone })),
    shifts: {
      white: (rules.shifts?.white ?? []).map(tag => ({ ...tag })),
      night: (rules.shifts?.night ?? []).map(tag => ({ ...tag })),
    },
    drills: (rules.drills ?? []).map(drill => ({ ...drill })),
    roster: (rules.roster ?? []).map(group => ({
      ...group,
      leader: group.leader?.trim() || undefined,
      members: [...(group.members ?? [])],
    })),
    rotation: {
      anchorDate: rotation.anchorDate ?? '',
      groupOrder: [...(rotation.groupOrder ?? [])],
      leaders: { white: [...(rotation.leaders?.white ?? [])], night: [...(rotation.leaders?.night ?? [])] },
      posts: { white: [...(rotation.posts?.white ?? [])], night: [...(rotation.posts?.night ?? [])] },
      assignees: {
        white: Object.fromEntries(Object.entries(rotation.assignees?.white ?? {}).map(([name, list]) => [name, [...(list ?? [])]])),
        night: Object.fromEntries(Object.entries(rotation.assignees?.night ?? {}).map(([name, list]) => [name, [...(list ?? [])]])),
      },
      patrolGroups: [...(rotation.patrolGroups ?? [])],
    },
    updatedAt: rules.updatedAt ?? 0,
  };
}

/** 按树的先序展示，保留同级顺序，不重排保存的数据。 */
export function zoneRows(zones: DutyRuleZone[]) {
  const children = new Map<string, DutyRuleZone[]>();
  for (const zone of zones) {
    const parent = zone.parentId ?? '';
    const list = children.get(parent) ?? [];
    list.push(zone);
    children.set(parent, list);
  }
  const rows: { zone: DutyRuleZone; depth: number; childCount: number; total: number }[] = [];
  const seen = new Set<string>();
  function visit(zone: DutyRuleZone, depth: number) {
    if (seen.has(zone.id)) return 0;
    seen.add(zone.id);
    const list = children.get(zone.id) ?? [];
    const row = { zone, depth, childCount: list.length, total: zone.weight ?? 1 };
    rows.push(row);
    if (list.length) row.total = list.reduce((sum, child) => sum + visit(child, depth + 1), 0);
    return row.total;
  }
  children.get('')?.forEach(root => visit(root, 0));
  // 旧数据缺失上级或成环时仍能在编辑器中修正。
  zones.forEach(zone => visit(zone, 0));
  return rows;
}

/** 只有最末层区域带权重；被引用的父级本身不参与分配。 */
export function leafZones(zones: DutyRuleZone[]) {
  const parents = new Set(zones.map(zone => zone.parentId).filter(Boolean));
  return zones.filter(zone => !parents.has(zone.id));
}

/** 解析巡检岗位名称对应的区域 ID：优先当前班次已发布标签，其次按区域名称直接匹配。 */
export function zoneIdForLabel(rules: DutyRules | undefined, side: 'white' | 'night', label: string): string | undefined {
  if (!rules) return undefined;
  const normalize = (value: string) => value.normalize('NFKC').trim().replace(/^副岗位\s*/, '').replace(/\s+/g, '');
  const name = normalize(label);
  const ids = new Set(rules.zones.map(zone => zone.id));
  const matches = rules.shifts[side]?.filter(item => item.kind === 'patrol' && normalize(item.name) === name && item.zoneId && ids.has(item.zoneId));
  const candidates = new Set(matches?.map(item => item.zoneId));
  if (candidates.size === 1) return matches?.[0]?.zoneId;
  const zones = rules.zones.filter(zone => normalize(zone.name) === name);
  return zones.length === 1 ? zones[0].id : undefined;
}

/** 巡检标签汇总到最上层区域，用于展示时避免同一大标签重复出现。 */
export function zoneRoot(zones: DutyRuleZone[], zoneId?: string): DutyRuleZone | undefined {
  if (!zoneId) return undefined;
  const byId = new Map(zones.map(zone => [zone.id, zone]));
  let current = byId.get(zoneId);
  const seen = new Set<string>();
  while (current?.parentId && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = byId.get(current.parentId);
    if (!parent) break;
    current = parent;
  }
  return current;
}

/** 自身及全部后代：设置上级区域时必须排除，否则会形成环导致叶子区域为空。 */
export function zoneSubtreeIds(zones: DutyRuleZone[], id: string) {
  const blocked = new Set([id]);
  for (let changed = true; changed;) {
    changed = false;
    for (const zone of zones) {
      if (!blocked.has(zone.id) && zone.parentId && blocked.has(zone.parentId)) {
        blocked.add(zone.id);
        changed = true;
      }
    }
  }
  return blocked;
}

// 从叶子向上合并。每一级必须覆盖所有直属子区域，重复标签不能代替缺失的区域。
export function aggregatePatrolTags<T extends { label: string; kind: string; zoneId?: string }>(
  tags: T[], zones: DutyRuleZone[], zoneOf: (label: string) => string | undefined,
): T[] {
  if (!zones.length || !tags.some(t => t.kind === 'patrol')) return tags;
  const children = new Map<string, DutyRuleZone[]>();
  for (const zone of zones) {
    if (!zone.parentId) continue;
    const list = children.get(zone.parentId) ?? [];
    list.push(zone);
    children.set(zone.parentId, list);
  }
  const zoneIds = new Set(zones.map(zone => zone.id));
  const covered = new Map<string, number>();
  const result = new Map(tags.map((t, i) => [i, t]));
  tags.forEach((t, i) => {
    if (t.kind !== 'patrol') return;
    const id = t.zoneId && zoneIds.has(t.zoneId) ? t.zoneId : zoneOf(t.label);
    if (id && zoneIds.has(id)) covered.set(id, i);
  });
  function visit(zone: DutyRuleZone) {
    const list = children.get(zone.id);
    if (!list) return;
    list.forEach(visit);
    if (!list.every(child => covered.has(child.id))) return;
    const indices = list.map(child => covered.get(child.id)!);
    const first = Math.min(...indices);
    indices.forEach(i => result.delete(i));
    result.set(first, { ...tags[first], label: zone.name, zoneId: zone.id });
    covered.set(zone.id, first);
  }
  zones.filter(z => !z.parentId).forEach(visit);
  return tags.flatMap((_, i) => result.has(i) ? [result.get(i)!] : []);
}

export type { DutyRuleDrill, DutyRuleRoster, DutyRuleRotation, DutyRuleTag, DutyRuleZone, DutyRules };

/**
 * 保存前自查：服务端只会回一句“标签、区域或循环顺序无效”，
 * 这里按同样规则先定位到具体是哪一项，直接告诉用户改哪里。
 */
export function validateDraft(rules: DutyRules): string | undefined {
  const library = rules.tagLibrary ?? [];
  if (library.length > 512) return '普通标签不能超过 512 个';
  if (library.some(tag => !tag.name.trim() || tag.name.length > 200)) return '标签名称应为 1 到 200 个字';
  if (new Set(library.map(tag => tag.kind + ':' + tag.name.trim())).size !== library.length) return '同类型标签名称不能重复';
  if (rules.zones.length > 512) return '区域超过 512 个，请精简后再保存';
  if (rules.drills.length > 512) return '演练超过 512 条，请精简后再保存';
  if (rules.roster.length > 64) return '班组超过 64 组，请精简后再保存';
  const lists = [...rules.roster.map(group => group.members), rules.rotation.groupOrder,
    ...Object.values(rules.rotation.leaders), ...Object.values(rules.rotation.posts)];
  if (lists.some(list => list.some(item => !item.trim()))) return '名单或轮换顺序有空项，请检查连续或末尾的分隔符';
  if (rules.rotation.groupOrder.length > 64) return '班组顺序超过 64 项，请精简后再保存';
  const ids = new Set<string>();
  for (const zone of rules.zones) {
    if (!zone.id || !/^[A-Za-z0-9_-]{1,100}$/.test(zone.id)) return '区域标识无效，请刷新后重新添加区域';
    if (ids.has(zone.id)) return `区域「${zone.name || zone.id}」重复，请删除多余的区域`;
    ids.add(zone.id);
    if (!zone.name.trim()) return '有一个区域没有名称，请补全后再保存';
    if (zone.name.length > 200) return `区域「${zone.name.slice(0, 12)}…」名称超过 200 字`;
    if (zone.weight !== undefined
      && !(Number.isFinite(zone.weight) && zone.weight >= 0 && zone.weight <= 10000)) {
      return `区域「${zone.name}」的权重要在 0 到 10000 之间`;
    }
  }
  for (const zone of rules.zones) {
    if (zone.parentId && !ids.has(zone.parentId)) return `区域「${zone.name}」的上级区域已不存在，请重新选择`;
    // 上级链走不到顶层就是有环，服务端会拒绝保存，这里提前指出来。
    let cursor = zone.parentId;
    for (let steps = 0; cursor; steps += 1) {
      if (steps > rules.zones.length) return `区域「${zone.name}」的上级关系形成了循环，请重新选择上级区域`;
      cursor = rules.zones.find(item => item.id === cursor)?.parentId;
    }
  }
  for (const [shift, label] of [['white', '白班'], ['night', '夜班']] as const) {
    const seen = new Set<string>();
    if (rules.shifts[shift].length > 256) return `${label}标签超过 256 个，请精简后再保存`;
    for (const tag of rules.shifts[shift]) {
      if (!tag.id || !/^[A-Za-z0-9_-]{1,100}$/.test(tag.id)) return `${label}标签标识无效，请刷新后重新添加`;
      if (seen.has(tag.id)) return `${label}标签「${tag.name || tag.id}」重复，请删除多余的标签`;
      seen.add(tag.id);
      if (!tag.name.trim()) return `${label}有一个标签没有名称，请补全后再保存`;
      if (tag.name.length > 200) return `${label}标签「${tag.name.slice(0, 12)}…」名称超过 200 字`;
      if (tag.zoneId && !ids.has(tag.zoneId)) return `${label}标签「${tag.name}」关联的区域已删除，请重新选择区域`;
    }
  }
  for (const drill of rules.drills) {
    if (!drill.name.trim()) return '有一个演练没有名称，请补全后再保存';
    if (drill.name.length > 4000) return `演练「${drill.name.slice(0, 12)}…」名称过长`;
  }
  for (const field of ['scene', 'major'] as const) {
    const over = rules.drills.find(drill => (drill[field] ?? '').length > 4000);
    if (over) return `演练「${over.name.slice(0, 12)}…」的场景或专业内容超过 4000 字`;
  }
  for (const group of rules.roster) {
    if ((group.group ?? '').length > 40) return `班组「${group.group}」名称超过 40 字`;
    if ((group.leader ?? '').length > 256) return `班组「${group.group || '未命名'}」的值班长姓名超过 256 字`;
    if (group.members.some(name => name.length > 256)) return `班组「${group.group || '未命名'}」里有人名超过 256 字`;
  }
  for (const [shift, label] of [['white', '白班'], ['night', '夜班']] as const) {
    const assignees = rules.rotation.assignees?.[shift] ?? {};
    if (Object.keys(assignees).length > 256) return `${label}名单超过 256 项，请精简后再保存`;
    for (const [name, list] of Object.entries(assignees)) {
      if (!name.trim() || name.length > 200) return `${label}名单的标签名称应为 1 到 200 个字`;
      if (list.length > 256) return `${label}「${name}」名单过长，请精简后再保存`;
      if (list.some(item => !item.trim() || item.length > 256)) return `${label}「${name}」名单有空项或姓名超过 256 字`;
    }
  }
  for (const list of [
    rules.rotation.groupOrder, rules.rotation.leaders.white, rules.rotation.leaders.night,
    rules.rotation.posts.white, rules.rotation.posts.night, rules.rotation.patrolGroups ?? [],
  ]) {
    if (list.length > 256) return '循环顺序里的项目过多，请精简后再保存';
    if (list.some(item => item.length > 256)) return '循环顺序里有一项超过 256 字';
  }
  if ((rules.rotation.patrolGroups ?? []).some(item => !item.trim())) return '巡检分配班组有空项，请检查连续或末尾的分隔符';
  return undefined;
}

// 岗位引用稳定的区域 ID，名称和循环顺序跟随区域编辑，删除引用不会删除区域。
export function syncPatrolReferences(rules: DutyRules, previous: DutyRules = rules): DutyRules {
  const byId = new Map(rules.zones.map(zone => [zone.id, zone]));
  // 旧表的普通岗位只存在于班次中，按类型和名称合并一次，保留两班原有引用顺序和 ID。
  const tagLibrary = [...(rules.tagLibrary ?? [])];
  const ordinary = new Map(tagLibrary.map(tag => [tag.id, tag]));
  const next = {
    ...rules, tagLibrary, shifts: { ...rules.shifts },
    rotation: {
      ...rules.rotation,
      posts: { ...rules.rotation.posts },
      assignees: {
        white: { ...rules.rotation.assignees?.white },
        night: { ...rules.rotation.assignees?.night },
      },
    },
  };
  for (const side of ['white', 'night'] as const) {
    const rename = new Map<string, string>();
    next.shifts[side] = rules.shifts[side].flatMap<DutyRuleTag>(tag => {
      if (tag.kind !== 'patrol') {
        let entry = tag.tagId ? ordinary.get(tag.tagId)
          : tagLibrary.find(item => item.name === tag.name && item.kind === tag.kind);
        if (!entry && !tag.tagId) {
          entry = { id: newDutyRuleId(), name: tag.name, kind: tag.kind };
          tagLibrary.push(entry);
          ordinary.set(entry.id, entry);
        }
        if (!entry) return [];
        rename.set(tag.name, entry.name);
        return [{ id: tag.id, tagId: entry.id, name: entry.name, kind: entry.kind }];
      }
      const zone = tag.zoneId && byId.get(tag.zoneId);
      if (!zone) return [];
      rename.set(tag.name, zone.name);
      return [{ ...tag, name: zone.name }];
    });
    const names = new Set(next.shifts[side].map(tag => tag.name));
    const removed = new Set(previous.shifts[side].filter(tag => !names.has(tag.name)).map(tag => tag.name));
    next.rotation.posts[side] = rules.rotation.posts[side].flatMap(name =>
      names.has(name) ? [name] : rename.has(name) ? [rename.get(name)!] : removed.has(name) ? [] : [name]);
    const oldIds = new Set(previous.shifts[side].map(tag => tag.id));
    for (const tag of next.shifts[side]) {
      if (!oldIds.has(tag.id) && !next.rotation.posts[side].includes(tag.name)) {
        next.rotation.posts[side].push(tag.name);
      }
    }
    const individual = new Set(next.shifts[side].filter(tag => tag.kind !== 'patrol').map(tag => tag.name));
    const assignees: Record<string, string[]> = {};
    for (const [name, list] of Object.entries(rules.rotation.assignees?.[side] ?? {})) {
      const target = individual.has(name) ? name : rename.get(name);
      if (target && individual.has(target)) assignees[target] = [...list];
    }
    next.rotation.assignees[side] = assignees;
  }
  return next;
}

export function referencedLeaves(rules: DutyRules, side: 'white' | 'night') {
  const tree = zoneRows(rules.zones);
  const result = new Map<string, DutyRuleZone>();
  const order = rules.rotation.posts[side];
  const rank = (t: DutyRuleTag) => order.includes(t.name) ? order.indexOf(t.name) : order.length;
  const refs = rules.shifts[side].filter(t => t.kind === 'patrol' && t.zoneId).sort((a,b) => rank(a) - rank(b));
  for (const ref of refs) {
    const start = tree.findIndex(r => r.zone.id === ref.zoneId);
    if (start < 0) continue;
    for (let i = start; i < tree.length && (i === start || tree[i].depth > tree[start].depth); i++) {
      if (!tree[i].childCount) result.set(tree[i].zone.id, tree[i].zone);
    }
  }
  return [...result.values()];
}

export function assignDutyTag(rules: DutyRules, side: 'white' | 'night', key: string): DutyRules {
  const zone = rules.zones.find(z => key === 'zone:' + z.id);
  const item = rules.tagLibrary?.find(t => key === 'tag:' + t.id);
  const list = rules.shifts[side];
  if (!zone && !item) return rules;
  if (list.some(t => zone ? t.zoneId === zone.id : t.tagId === item?.id)) return rules;
  const id = newDutyRuleId();
  const tag: DutyRuleTag = zone ? { id, zoneId: zone.id, name: zone.name, kind: 'patrol' }
    : { id, tagId: item!.id, name: item!.name, kind: item!.kind };
  return { ...rules, shifts: { ...rules.shifts, [side]: [...list, tag] } };
}

type RuleVersion = { published: boolean; revision: number; updatedAt: number; bound: boolean };
export function preferDutyRules(next: RuleVersion, previous: RuleVersion): boolean {
  // Rollbacks may publish an older revision with a newer timestamp.
  const priority = Number(next.published) - Number(previous.published)
    || next.updatedAt - previous.updatedAt || next.revision - previous.revision
    || Number(next.bound) - Number(previous.bound);
  return priority >= 0;
}
