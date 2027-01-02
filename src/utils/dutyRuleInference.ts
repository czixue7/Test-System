import type { DutySchedule, DutyRules, DutyRoleAssignment } from '../types';
import { aggregatePatrolTags, referencedLeaves, emptyDutyRules, newDutyRuleId, zoneRoot, zoneRows, floorRank } from './dutyRules';
import { dutyPostKind, postLabel, roleShiftCategory, normalizeRolePersonOrder } from './dutyRoleEdits';
import { canonicalJson } from './dataSyncMerge';

type Schedule = Pick<DutySchedule, 'shifts' | 'roles' | 'drills' | 'weekDrills'>;

export function inferDutyRules(schedule: Schedule): DutyRules {
  const rules = emptyDutyRules();
  const groups = new Map<string, Set<string>>();
  const addPerson = (group = '', person = '') => {
    if (!person.trim()) return;
    const key = group.trim();
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key)!.add(person.trim());
  };
  const firstDay = new Map<string, string>();
  for (const shift of schedule.shifts) {
    const group = (shift.originGroup ?? shift.group ?? '').trim();
    addPerson(group, shift.personInCharge);
    if (group && shift.shiftType === 'morning' && shift.date < (firstDay.get(group) ?? '9999-12-31')) {
      firstDay.set(group, shift.date);
    }
  }
  const rotation = rules.rotation;
  const roles = [...(schedule.roles ?? [])].sort((a, b) => a.date.localeCompare(b.date));
  for (const role of roles) {
    const side = roleShiftCategory(role.shiftType);
    const leader = role.leader?.trim();
    if (leader && !rotation.leaders[side].includes(leader)) rotation.leaders[side].push(leader);
    addPerson(role.group, leader);
    if (role.group && side === 'white' && !firstDay.has(role.group)) firstDay.set(role.group, role.date);
    for (const post of role.posts) {
      addPerson(role.group, post.person);
      const name = postLabel(post.name);
      if (!name || rotation.posts[side].includes(name)) continue;
      const kind = post.kind ?? dutyPostKind(name);
      let zoneId: string | undefined;
      if (kind === 'patrol') {
        let zone = rules.zones.find(z => z.name === name);
        if (!zone) {
          zone = { id: newDutyRuleId(), name, weight: 1 };
          rules.zones.push(zone);
        }
        zoneId = zone.id;
      }
      rules.shifts[side].push({ id: newDutyRuleId(), name, kind, zoneId });
      rotation.posts[side].push(name);
    }
  }
  rules.roster = Array.from(groups, ([group, members]) => ({ group, members: [...members] }));
  rotation.groupOrder = [...firstDay.keys()].sort((a, b) => firstDay.get(a)!.localeCompare(firstDay.get(b)!));
  rotation.anchorDate = firstDay.get(rotation.groupOrder[0]) ?? roles[0]?.date ?? schedule.shifts[0]?.date ?? '';
  for (const { name, week, scene, major } of schedule.weekDrills ?? []) {
    rules.drills.push({ name, week, scene, major });
  }
  for (const name of new Set(schedule.drills?.map(d => d.name.trim()))) {
    if (name) rules.drills.push({ name });
  }
  return rules;
}

export function recognitionSummary(rules: DutyRules) {
  return '识别草稿 · 白班 ' + rules.shifts.white.length + ' 项，夜班 ' + rules.shifts.night.length
    + ' 项，巡检区域 ' + rules.zones.length + ' 个，演练 ' + rules.drills.length + ' 项，名单 '
    + rules.roster.length + ' 组。循环按首次出现顺序推测，权重默认 1，请核对后保存。';
}

type PatrolTask = {
  id: string; name: string; weight: number; floor: string; rank: number; chain: string[];
};
type PatrolUnit = { tasks: PatrolTask[]; weight: number; floor: string; first: PatrolTask; last: PatrolTask };

function buildPatrol(rules: DutyRules, side: 'white' | 'night', splitLowRooms = false) {
  const tree = zoneRows(rules.zones);
  const treeIndex = new Map(tree.map((row, index) => [row.zone.id, index]));
  const byId = new Map(rules.zones.map(zone => [zone.id, zone]));
  // 楼层节点可能挂在 D07 这类总区域下，沿上级链找最近的楼层节点（柴发/一层…屋面）。
  const floorOf = (zoneId: string) => {
    let current = byId.get(zoneId);
    let floor: { id: string; rank: number } | undefined;
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      const rank = floorRank(current.name);
      if (rank !== undefined && (!floor || rank < floor.rank)) floor = { id: current.id, rank };
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return floor;
  };
  const ancestors = (zoneId: string) => {
    const chain: string[] = [];
    let current = byId.get(zoneId);
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.push(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return chain;
  };
  const rawTasks = referencedLeaves(rules, side)
    // 白班的「辅助巡检」是岗位标记，不参与巡检区域自动分配。
    .filter(zone => !(side === 'white' && zone.name.trim() === '辅助巡检'))
    .map(zone => {
      const floor = floorOf(zone.id);
      const root = zoneRoot(rules.zones, zone.id);
      return {
        id: zone.id, name: zone.name, weight: zone.weight ?? 1,
        floor: floor?.id ?? root?.id ?? '',
        rank: floor?.rank ?? 200 + (treeIndex.get(root?.id ?? '') ?? 0),
        chain: ancestors(zone.id),
      };
    }).sort((a, b) => a.rank - b.rank || (treeIndex.get(a.id) ?? 0) - (treeIndex.get(b.id) ?? 0));
  const taskById = new Map(rawTasks.map(task => [task.id, task]));
  const makeUnit = (list: PatrolTask[]): PatrolUnit => ({
    tasks: list,
    weight: list.reduce((sum, task) => sum + task.weight, 0),
    floor: list[0].floor,
    first: list[0],
    last: list[list.length - 1],
  });
  const tasksByFloor = new Map<string, typeof rawTasks>();
  for (const task of rawTasks) {
    const list = tasksByFloor.get(task.floor) ?? [];
    list.push(task);
    tasksByFloor.set(task.floor, list);
  }
  const floorOrder = [...tasksByFloor.keys()].sort((a, b) =>
    (tasksByFloor.get(a)![0].rank - tasksByFloor.get(b)![0].rank)
    || (treeIndex.get(a) ?? 0) - (treeIndex.get(b) ?? 0));
  // 带左右分支的楼层可拆成左右两组；只有单个左右叶子的辅助楼层（如柴发、屋面）
  // 与最近的普通楼层配对，按左/右分别组合，避免把整层辅助区域硬塞给同一个人。
  const branchInfo = (floorId: string) => {
    const children = rules.zones.filter(zone => zone.parentId === floorId);
    const left = children.find(zone => /^[(（]左[)）]/.test(zone.name));
    const right = children.find(zone => /^[(（]右[)）]/.test(zone.name));
    if (!left || !right) return undefined;
    const floorTasks = tasksByFloor.get(floorId) ?? [];
    const under = (zoneId: string) => floorTasks.filter(task => task.chain.includes(zoneId));
    const leftTasks = under(left.id), rightTasks = under(right.id);
    const common = floorTasks.filter(task => !leftTasks.includes(task) && !rightTasks.includes(task));
    const main = leftTasks.some(task => task.id !== left.id) || rightTasks.some(task => task.id !== right.id);
    return { left: leftTasks.map(task => task.id), right: rightTasks.map(task => task.id), common: common.map(task => task.id), main };
  };
  const branches = new Map(floorOrder.map(id => [id, branchInfo(id)]));
  const mainFloors = floorOrder.filter(id => branches.get(id)?.main);
  const auxFloors = floorOrder.filter(id => {
    const info = branches.get(id);
    return info && !info.main && info.left.length === 1 && info.right.length === 1;
  });
  const pairOfMain = new Map<string, string>();
  const pairedAux = new Set<string>();
  for (const aux of auxFloors) {
    const auxRank = tasksByFloor.get(aux)![0].rank;
    const candidate = mainFloors
      .filter(main => ![...pairOfMain.values()].includes(main))
      .sort((a, b) => Math.abs(tasksByFloor.get(a)![0].rank - auxRank) - Math.abs(tasksByFloor.get(b)![0].rank - auxRank))[0];
    if (!candidate) continue;
    pairOfMain.set(candidate, aux);
    pairedAux.add(aux);
  }
  const pairedFloors = new Map<string, string>();
  for (const [main, aux] of pairOfMain) {
    pairedFloors.set(main, aux);
    pairedFloors.set(aux, main);
  }
  // 左右分支各自作为一个不可拆分的分配单元：同一人的标签集中在同一层/同一分支，
  // 避免为了微小权重差把一层拆成一堆零散标签，展示时也能汇总成「(右)一层」或「二层」。
  // 特殊情况下（权重实在难以平衡）才把强弱电间、电池间从分支拆出作为独立小单元。
  const isLowRoom = (name: string) => /强弱电间|电池间/.test(name);
  const toUnits = (tasks: PatrolTask[]) => {
    if (!tasks.length) return [] as PatrolUnit[];
    if (!splitLowRooms) return [makeUnit(tasks)];
    const low = tasks.filter(task => isLowRoom(task.name));
    const core = tasks.filter(task => !isLowRoom(task.name));
    if (!low.length || !core.length) return [makeUnit(tasks)];
    return [makeUnit(core), makeUnit(low)];
  };
  const branchUnits = (floorId: string) => {
    const info = branches.get(floorId)!;
    const listOf = (ids: string[]) => ids.map(id => taskById.get(id)!);
    return {
      left: toUnits(listOf(info.left)),
      right: toUnits(listOf(info.right)),
      common: info.common.map(id => makeUnit([taskById.get(id)!])),
    };
  };
  const units: PatrolUnit[] = [];
  const usedFloors = new Set<string>();
  const emit = (list: PatrolUnit[]) => { units.push(...list); };
  for (const floorId of floorOrder) {
    if (usedFloors.has(floorId)) continue;
    if (pairedAux.has(floorId)) continue;
    const aux = pairOfMain.get(floorId);
    if (aux) {
      const main = branchUnits(floorId);
      const extra = branchUnits(aux);
      emit(extra.left);
      emit(main.left);
      emit(main.common);
      emit(extra.common);
      emit(extra.right);
      emit(main.right);
      usedFloors.add(floorId);
      usedFloors.add(aux);
    } else if (branches.get(floorId)) {
      const branch = branchUnits(floorId);
      emit(branch.left);
      emit(branch.common);
      emit(branch.right);
      usedFloors.add(floorId);
    } else {
      emit((tasksByFloor.get(floorId) ?? []).map(task => makeUnit([task])));
      usedFloors.add(floorId);
    }
  }
  return { units, byId, pairedFloors };
}

// 巡检分配默认按楼层顺序：柴发 → 一层 → 二层 → 三层 → 四层 → 五层 → 屋面，其余区域排在后面。
// 按楼层顺序排好任务后切成连续分段分给每个人：
// 1. 每人至少分到一个标签；
// 2. 优先把整层的标签分给同一个人，只有均衡收益明显超过拆层代价时才拆开一层；
// 3. 同时尽量不拆同一分支，让每个人拿到的标签连续且少，避免同一人跨多个楼层来回跑。
type PatrolRow = { person: string; weight: number; tags: string[]; zoneIds: string[] };

export function balancePatrol(rules: DutyRules, side: 'white' | 'night', members: string[], round: number,
  previous?: DutyRoleAssignment['posts'], options?: { splitLowRooms?: boolean }): PatrolRow[] {
  const people = [...new Set(members.map(m => m.trim()).filter(Boolean))];
  const rows = people.map((_, i) => ({
    person: people[(i + round) % people.length], weight: 0, tags: [] as string[], zoneIds: [] as string[],
  }));
  if (!rows.length) return rows;
  const { units, byId, pairedFloors } = buildPatrol(rules, side, options?.splitLowRooms);
  const preferredGroupOf = (floor: string) => {
    const pair = pairedFloors.get(floor);
    return pair ? [floor, pair].sort().join('|') : undefined;
  };
  const unitSideOf = (unit: PatrolUnit) => {
    const chain = unit.first.chain;
    const index = chain.indexOf(unit.floor);
    const branchId = index > 0 ? chain[index - 1] : unit.floor;
    const name = byId.get(branchId)?.name ?? '';
    return /左/.test(name) ? 'L' : /右/.test(name) ? 'R' : branchId;
  };
  const finish = (result: PatrolRow[]): PatrolRow[] => {
    if (options?.splitLowRooms || !rules.zones.some(zone => /强弱电间|电池间/.test(zone.name))) return result;
    const weights = result.map(row => row.weight);
    if (!weights.length) return result;
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const average = total / weights.length;
    const min = Math.min(...weights), max = Math.max(...weights);
    if (min <= 1e-9 || max - min > average * 0.75) {
      return balancePatrol(rules, side, members, round, previous, { splitLowRooms: true });
    }
    return result;
  };
  const count = rows.length;
  const total = units.reduce((sum, unit) => sum + unit.weight, 0);
  const target = total / count;
  const previousOwners = new Map<string, string>();
  const previousRank = new Map<string, number>();
  let postOrder = 0;
  for (const post of previous ?? []) {
    const person = post.person?.trim();
    if (!person || !post.zoneId) continue;
    previousOwners.set(post.zoneId, person);
    previousRank.set(post.zoneId, postOrder++);
  }
  if (previousOwners.size) {
    const rowByPerson = new Map(rows.map(row => [row.person, row]));
    const singleTaskUnit = (task: PatrolTask): PatrolUnit => ({
      tasks: [task], weight: task.weight, floor: task.floor, first: task, last: task,
    });
    type UnitEntry = { unit: PatrolUnit; index: number; rank: number };
    let personUnits = new Map<string, UnitEntry[]>(people.map(person => [person, []]));
    const weightOf = (list: UnitEntry[]) => list.reduce((sum, entry) => sum + entry.unit.weight, 0);
    const labelCountOf = (list: UnitEntry[]) => {
      if (!list.length) return 0;
      const tags = list.flatMap(entry => entry.unit.tasks.map(task => ({
        label: task.name, kind: 'patrol' as const, zoneId: task.id,
      })));
      return aggregatePatrolTags(tags, rules.zones, () => undefined).length;
    };
    const cloneUnits = (map: typeof personUnits) =>
      new Map(people.map(person => [person, [...map.get(person)!]]));
    const scoreOf = (map: typeof personUnits) => people.reduce((sum, person) =>
      sum + (weightOf(map.get(person)!) - target) ** 2, 0);
    const compareKeys = (a: number[], b: number[]) => {
      for (let i = 0; i < a.length; i++) {
        if (a[i] < b[i] - 1e-9) return -1;
        if (a[i] > b[i] + 1e-9) return 1;
      }
      return 0;
    };
    const unitRank = (unit: PatrolUnit) => Math.min(...unit.tasks.map(task =>
      previousRank.get(task.id) ?? Number.MAX_SAFE_INTEGER));
    const freeTasks: Array<{ task: PatrolTask; index: number; rank: number }> = [];
    units.forEach((unit, index) => {
      const owners = unit.tasks.map(task => previousOwners.get(task.id)?.trim());
      const singleOwner = owners.length > 0 && owners[0]
        && owners.every(owner => owner === owners[0]) && personUnits.has(owners[0]!)
        ? owners[0]! : undefined;
      if (singleOwner) {
        personUnits.get(singleOwner)!.push({ unit, index, rank: unitRank(unit) });
        return;
      }
      unit.tasks.forEach((task, ti) => {
        const owner = owners[ti];
        if (owner && personUnits.has(owner)) {
          personUnits.get(owner)!.push({
            unit: singleTaskUnit(task), index, rank: previousRank.get(task.id) ?? Number.MAX_SAFE_INTEGER,
          });
        } else {
          freeTasks.push({ task, index, rank: previousRank.get(task.id) ?? Number.MAX_SAFE_INTEGER });
        }
      });
    });
    for (const person of people) {
      personUnits.get(person)!.sort((a, b) => a.rank - b.rank || a.index - b.index);
    }
    // 被移出人员的区域可按机房、配电室、电池间、强弱电间等末级区域拆开，
    // 依次分给当前权重最低的人，使最终权重尽量接近平均值；
    // 权重相同时再优先保持屋面和五层、柴发和一层同组，并减少标签数量。
    freeTasks.sort((a, b) => b.task.weight - a.task.weight || a.index - b.index || a.rank - b.rank);
    for (const item of freeTasks) {
      const taskUnit = singleTaskUnit(item.task);
      const entry: UnitEntry = { unit: taskUnit, index: item.index, rank: item.rank };
      const group = preferredGroupOf(item.task.floor);
      let bestPerson = people[0];
      let bestKey: number[] | null = null;
      for (const person of people) {
        const list = personUnits.get(person)!;
        const personGroups = list.map(existing => preferredGroupOf(existing.unit.floor)).filter(Boolean);
        const conflict = !!group && personGroups.some(existing => existing !== group);
        let affinity = 0;
        if (group && personGroups.includes(group)) {
          const pairFloor = pairedFloors.get(item.task.floor);
          const sameSide = list.some(existing => existing.unit.floor === pairFloor
            && unitSideOf(existing.unit) === unitSideOf(taskUnit));
          affinity = sameSide ? 2 : 1;
        }
        const weight = weightOf(list);
        const currentLabels = labelCountOf(list);
        const resultLabels = labelCountOf([...list, entry]);
        const overlap = list.filter(existing => existing.unit.floor === item.task.floor).length;
        const key = [weight, conflict ? 1 : 0, -affinity, currentLabels, resultLabels, overlap];
        if (!bestKey || compareKeys(key, bestKey) < 0) {
          bestKey = key;
          bestPerson = person;
        }
      }
      personUnits.get(bestPerson)!.push(entry);
    }
      // 如果新勾选的人还没有单元，从当前最重且不止一个单元的人那里整单元让出，
      // 取权重最接近平均值的分配结果。
      for (let guard = 0; guard < people.length; guard++) {
        const recipient = people.find(person => personUnits.get(person)!.length === 0);
        if (!recipient) break;
        const simulated = cloneUnits(personUnits);
        let bestScore = scoreOf(simulated);
        let bestState = cloneUnits(simulated);
        let recipientWeight = weightOf(simulated.get(recipient)!);
        for (let step = 0; step < units.length && recipientWeight < target - 1e-9; step++) {
          const donor = people
            .filter(person => person !== recipient && simulated.get(person)!.length > 1)
            .sort((a, b) => weightOf(simulated.get(b)!) - weightOf(simulated.get(a)!))[0];
          if (!donor) break;
          const donorList = simulated.get(donor)!;
          const [moved] = donorList.splice(donorList.length - 1, 1);
          simulated.get(recipient)!.push(moved);
          recipientWeight += moved.unit.weight;
          const nextScore = scoreOf(simulated);
          if (nextScore < bestScore - 1e-9) {
            bestScore = nextScore;
            bestState = cloneUnits(simulated);
          }
        }
        const changed = people.some(person => bestState.get(person)!.length !== personUnits.get(person)!.length);
        personUnits = bestState;
        if (!changed) break;
      }
      for (const person of people) {
        const list = personUnits.get(person)!;
        const row = rowByPerson.get(person)!;
        row.tags = list.flatMap(({ unit }) => unit.tasks.map(task => task.name));
        row.zoneIds = list.flatMap(({ unit }) => unit.tasks.map(task => task.id));
        row.weight = weightOf(list);
      }
      return finish(rows);
  }
  const prefix = [0];
  for (const unit of units) prefix.push(prefix[prefix.length - 1] + unit.weight);
  // 拆开同一层要付出一定代价：目标权重平方的 5%。优先整层分配，
  // 但权重偏差明显时会继续拆分楼层以均衡负担；跨楼层的楼层边界不扣分。
  const splitPenalty = target * target * 0.05;
  const cutCost = (index: number) => {
    if (index <= 0 || index >= units.length) return 0;
    const before = units[index - 1].last, after = units[index].first;
    if (before.floor !== after.floor) {
      const beforeGroup = preferredGroupOf(before.floor);
      if (beforeGroup && beforeGroup === preferredGroupOf(after.floor)
        && unitSideOf(units[index - 1]) === unitSideOf(units[index])) {
        // 屋面和五层、柴发和一层尽量成对，不在两者之间切开。
        return splitPenalty * 4 + 20;
      }
      return 0;
    }
    const shared = before.chain.filter(id => after.chain.includes(id));
    // 去掉最顶层总区域（如 D07），它不参与展示聚合。
    const meaningful = shared.filter(id => byId.get(id)?.parentId);
    return splitPenalty + meaningful.length * 2;
  };
  const dp = Array.from({ length: count + 1 }, () => new Array<number>(units.length + 1).fill(Infinity));
  const from = Array.from({ length: count + 1 }, () => new Array<number>(units.length + 1).fill(-1));
  dp[0][0] = 0;
  // 任务足够分时要求每人至少拿到一个标签，避免为了不拆楼层而让人空着。
  const nonEmpty = units.length >= count;
  for (let k = 1; k <= count; k++) {
    for (let end = 0; end <= units.length; end++) {
      for (let start = 0; start <= end; start++) {
        if (nonEmpty && start === end) continue;
        if (dp[k - 1][start] === Infinity) continue;
        const weight = prefix[end] - prefix[start];
        const cost = dp[k - 1][start] + (weight - target) ** 2 + (start === end ? 0 : cutCost(start));
        if (cost < dp[k][end]) { dp[k][end] = cost; from[k][end] = start; }
      }
    }
  }
  const rowUnits = rows.map((): PatrolUnit[] => []);
  let end = units.length;
  for (let k = count; k >= 1; k--) {
    const start = from[k][end];
    const row = rowUnits[k - 1];
    for (let i = start; i < end; i++) row.push(units[i]);
    end = start;
  }
  // 连续分段后做一次局部分配微调：在整单元不拆分支的前提下，把偏重一方的单元移给偏轻一方，
  // 进一步缩小权重差。
  const totalWeight = (list: PatrolUnit[]) => list.reduce((sum, unit) => sum + unit.weight, 0);
  const floorSet = (list: PatrolUnit[]) => new Set(list.map(unit => unit.floor));
  for (let pass = 0; pass < units.length; pass++) {
    let improved = false;
    for (let i = 0; i < rows.length; i++) {
      for (let j = 0; j < rows.length; j++) {
        if (i === j) continue;
        const fromUnits = rowUnits[i], toUnits = rowUnits[j];
        const fromWeight = totalWeight(fromUnits), toWeight = totalWeight(toUnits);
        if (fromWeight <= toWeight || fromUnits.length <= 1) continue;
        const targetFloors = floorSet(toUnits);
        let bestIndex = -1;
        let bestScore = (fromWeight - target) ** 2 + (toWeight - target) ** 2;
        for (let k = 0; k < fromUnits.length; k++) {
          const unit = fromUnits[k];
          if (!targetFloors.has(unit.floor)) continue;
          const nextFrom = fromWeight - unit.weight;
          const nextTo = toWeight + unit.weight;
          const score = (nextFrom - target) ** 2 + (nextTo - target) ** 2;
          if (score < bestScore - 1e-9) { bestScore = score; bestIndex = k; }
        }
        if (bestIndex < 0) continue;
        const [unit] = fromUnits.splice(bestIndex, 1);
        toUnits.push(unit);
        improved = true;
      }
    }
    if (!improved) break;
  }
  for (let i = 0; i < rows.length; i++) {
    const list = rowUnits[i];
    rows[i].tags = list.flatMap(unit => unit.tasks.map(task => task.name));
    rows[i].zoneIds = list.flatMap(unit => unit.tasks.map(task => task.id));
    rows[i].weight = totalWeight(list);
  }
  return finish(rows);
}

export function whitePatrolRoles(role?: DutyRoleAssignment) {
  const main: string[] = [];
  const assist: string[] = [];
  for (const post of role?.posts ?? []) {
    const person = post.person?.trim();
    if (!person) continue;
    const label = postLabel(post.name);
    if (label === '辅助巡检') {
      if (!assist.includes(person)) assist.push(person);
      continue;
    }
    if (label && (post.kind ?? dutyPostKind(post.name)) === 'patrol' && !main.includes(person)) {
      main.push(person);
    }
  }
  return { main, assist };
}

// 白班巡检：默认由原岗位表中的两名巡检人员分担全部区域；选中辅助巡检等其他人时，
// 辅助人员只拿较小的一份（分支单元约四等份中的小份），其余由巡检人员保持较大份。
export function whitePatrolRows(rules: DutyRules, side: 'white' | 'night', members: string[], round: number, main: string[], assist: string[] = []) {
  const people = [...new Set(members.map(m => m.trim()).filter(Boolean))];
  const rows = people.map(person => ({
    person, weight: 0, tags: [] as string[], zoneIds: [] as string[],
  }));
  if (!rows.length) return rows;
  const { units } = buildPatrol(rules, side);
  const total = units.length;
  if (!total) return rows;
  const selected = new Set(people);
  const mainSelected: string[] = [];
  for (const person of main) {
    const name = person.trim();
    if (name && selected.has(name) && !mainSelected.includes(name)) mainSelected.push(name);
  }
  const mainSet = new Set(mainSelected);
  const others = people.filter(person => !mainSet.has(person));
  const order = [...mainSelected, ...others];
  const assistOrder: string[] = [];
  for (const person of assist) {
    const name = person.trim();
    if (name && !assistOrder.includes(name)) assistOrder.push(name);
  }
  const assistSet = new Set(assistOrder);
  const extraSelected = people.some(person => !mainSet.has(person) && !assistSet.has(person));
  const byPerson = new Map<string, PatrolUnit[]>(people.map(person => [person, []]));
  let assignedFixed = false;
  // 固定四份：两名巡检人员各有「大份 + 小份」，两名辅助巡检按原岗位顺序固定对应各自的小份。
  // 无论先点谁，欧某/祝某拿到的始终是同一份，不随点击顺序变化。
  if (mainSelected.length === 2 && assistOrder.length === 2 && !extraSelected && total >= 4) {
    const half = Math.floor(total / 2);
    const slices: Array<{ person: string; start: number; end: number }> = [];
    let valid = true;
    for (let index = 0; index < 2; index++) {
      const start = index === 0 ? 0 : half;
      const end = index === 0 ? half : total;
      const length = end - start;
      const smallCount = Math.max(1, Math.floor(length * 3 / 7));
      if (smallCount >= length) { valid = false; break; }
      const split = end - smallCount;
      const assistName = assistOrder[index];
      const assistSelected = selected.has(assistName);
      slices.push({ person: mainSelected[index], start, end: assistSelected ? split : end });
      if (assistSelected) slices.push({ person: assistName, start: split, end });
    }
    if (valid) {
      for (const slice of slices) byPerson.get(slice.person)!.push(...units.slice(slice.start, slice.end));
      assignedFixed = true;
    }
  }
  if (!assignedFixed) {
    const quotas = new Map<string, number>();
    let fallbackEqual = false;
    if (!mainSelected.length || !others.length) {
      fallbackEqual = true;
    } else {
      const m = mainSelected.length, o = others.length;
      let small = m >= 2
        ? Math.min(Math.floor(total / 4), Math.floor(total / (m + o)))
        : Math.floor(total / (m + o)) - 1;
      small = Math.max(1, small);
      if (small * o > total - m) small = Math.max(1, Math.floor((total - m) / o));
      const remaining = total - small * o;
      if (small < 1 || remaining < m) {
        fallbackEqual = true;
      } else {
        for (const person of others) quotas.set(person, small);
        const base = Math.floor(remaining / m);
        const extra = remaining % m;
        mainSelected.forEach((person, index) => quotas.set(person, base + (index < extra ? 1 : 0)));
      }
    }
    if (fallbackEqual) {
      const base = Math.floor(total / order.length);
      const extra = total % order.length;
      order.forEach((person, index) => quotas.set(person, base + (index < extra ? 1 : 0)));
    }
    let cursor = 0;
    for (const person of order) {
      const quota = quotas.get(person) ?? 0;
      byPerson.get(person)!.push(...units.slice(cursor, cursor + quota));
      cursor += quota;
    }
  }
  const rowByPerson = new Map(rows.map(row => [row.person, row]));
  for (const person of people) {
    const list = byPerson.get(person) ?? [];
    const row = rowByPerson.get(person)!;
    row.tags = list.flatMap(unit => unit.tasks.map(task => task.name));
    row.zoneIds = list.flatMap(unit => unit.tasks.map(task => task.id));
    row.weight = list.reduce((sum, unit) => sum + unit.weight, 0);
  }
  return rows;
}

function rotationRound(rules: DutyRules, date: string) {
  const days = (Date.parse(date) - Date.parse(rules.rotation.anchorDate || date)) / 86400000;
  return Number.isFinite(days) ? Math.max(0, Math.floor(days / Math.max(1, rules.rotation.groupOrder.length))) : 0;
}

// 单个非巡检标签（做表、保洁、休息、能耗表等）按 rotation.assignees 的名单顺序轮换。
function assignedPosts(rules: DutyRules, side: 'white' | 'night', round: number, available: string[]) {
  const lists = rules.rotation.assignees?.[side] ?? {};
  const members = new Set(available.map(name => name.trim()).filter(Boolean));
  const posts: DutyRoleAssignment['posts'] = [];
  const names = new Set<string>();
  for (const tag of rules.shifts[side]) {
    if (tag.kind === 'patrol') continue;
    const fraction = tag.name.match(/[（(]\s*(\d+)\s*[\/／]\s*(\d+)\s*[）)]\s*$/);
    if (fraction) {
      const index = Number(fraction[1]), total = Number(fraction[2]);
      if (total > 1 && index >= 1 && index <= total && (round % total) + 1 !== index) continue;
    }
    const rounds = (lists[tag.name] ?? [])
      .map(entry => entry.split(/[,，、]/).map(name => name.trim()).filter(Boolean))
      .filter(group => group.length > 0);
    if (!rounds.length) continue;
    names.add(tag.name);
    const selected = rounds[((round % rounds.length) + rounds.length) % rounds.length];
    const people = selected.filter(name => !members.size || members.has(name));
    for (const person of people) posts.push({ person, name: tag.name, kind: tag.kind });
  }
  return { posts, names };
}

// 只替换自动巡检岗位和已配置名单的单个标签。实际出勤优先，名单顺序用于解决同权重任务的分配顺序。
export function publishedPatrolRole(rules: DutyRules, group: string, side: 'white' | 'night', date: string,
  present: string[] | undefined, original?: DutyRoleAssignment, legacyPair = false): DutyRoleAssignment | undefined {
  const roster = rules.roster.find(item => item.group === group);
  if (!roster || (rules.rotation.anchorDate && date < rules.rotation.anchorDate)) return original;
  const members = present ? roster.members.filter(person => present.includes(person)) : roster.members;
  const available = present ? [...members, ...present.filter(person => !members.includes(person))] : members;
  const rosterLeader = roster.leader?.trim();
  const leader = rosterLeader || original?.leader?.trim();
  const round = rotationRound(rules, date);
  const assignment = assignedPosts(rules, side, round, available);
  const shiftType = side === 'night' ? 'night' : 'morning';
  const preserved = (role: DutyRoleAssignment | undefined, mode: 'replace' | 'assist' | 'all') =>
    (role?.posts ?? []).filter(post => {
      if (!post.name) return true;
      const label = postLabel(post.name);
      if (assignment.names.has(label)) return false;
      if (mode === 'all') return true;
      if (mode === 'assist' && side === 'white' && label === '辅助巡检') return true;
      return (post.kind ?? dutyPostKind(post.name)) !== 'patrol';
    });
  const onlyAssignments = (role?: DutyRoleAssignment): DutyRoleAssignment => ({
    ...role, date, group, shiftType,
    ...(leader ? { leader } : {}),
    posts: [...preserved(role, 'all'), ...assignment.posts],
  });
  // 巡检分配只覆盖配置的班组；未参与的班组仍应用值班长和单个标签名单。
  const patrolGroups = rules.rotation.patrolGroups ?? [];
  if (patrolGroups.length && !patrolGroups.includes(group)) {
    return original || assignment.posts.length || leader ? onlyAssignments(original) : original;
  }
  // 该班次没有配置任何巡检区域标签时，保留原有巡检岗位，只应用单个标签和值班长。
  if (!referencedLeaves(rules, side).length) {
    return original || assignment.posts.length || leader ? onlyAssignments(original) : original;
  }
  // 值班长默认不参与自动巡检分配，保留其值班长及其他岗位。
  const active = available.filter(person => person !== leader);
  if (!active.length) return original || assignment.posts.length || leader ? onlyAssignments(original) : original;
  if (side === 'white') {
    const whiteRoles = whitePatrolRoles(original);
    const mainActive = whiteRoles.main.filter(person => active.includes(person));
    // 没有可延续的分工时，也随班组轮次选择当班人员。
    const offset = legacyPair ? 0 : (round * 2) % active.length;
    const selected = mainActive.length ? mainActive : [...active.slice(offset), ...active.slice(0, offset)].slice(0, 2);
    const rows = whitePatrolRows(rules, side, selected, round, mainActive, whiteRoles.assist);
    const other = preserved(original, 'assist');
    const posts = rows.flatMap(row => row.tags.map((name, i) => ({
      person: row.person, name, kind: 'patrol' as const, zoneId: row.zoneIds[i],
    })));
    return {
      ...original, date, group, shiftType: 'morning',
      ...(leader ? { leader } : {}),
      posts: [...other, ...assignment.posts, ...posts],
    };
  }
  const rows = balancePatrol(rules, side, active, round);
  const other = preserved(original, 'replace');
  const posts = rows.flatMap(row => row.tags.map((name, i) => ({
    person: row.person, name, kind: 'patrol' as const, zoneId: row.zoneIds[i],
  })));
  return {
    ...original, date, group, shiftType: side === 'night' ? 'night' : 'morning',
    ...(leader ? { leader } : {}),
    posts: [...other, ...assignment.posts, ...posts],
  };
}

// 共享表仍传输完整岗位行，显示时只覆盖明确修改的字段，包含删除的岗位。
const postField = (post: DutyRoleAssignment['posts'][number]) =>
  post.name ? 'post/' + post.name : 'unassigned/' + JSON.stringify(post.person);

export function markRoleChanges(before: DutyRoleAssignment, after: DutyRoleAssignment) {
  const fields = new Set(before.manualFields ?? []);
  for (const field of ['leader', 'leaderLabel'] as const) {
    if ((before[field] ?? '') !== (after[field] ?? '')) fields.add(field);
  }
  const members = (row: DutyRoleAssignment, field: string) => JSON.stringify(
    row.posts.filter(p => postField(p) === field).map(p => p.person).sort());
  for (const key of new Set([...before.posts, ...after.posts].map(postField))) {
    if (members(before, key) !== members(after, key)) fields.add(key);
  }
  return { ...after, manualFields: [...fields] };
}

export function displayedDutyRole(rules: DutyRules, group: string, side: 'white' | 'night', date: string,
  present: string[] | undefined, row: DutyRoleAssignment | undefined,
  schedule?: Pick<DutySchedule, 'sourceRoles' | 'sharedAnnotations' | 'localDutyEdits'>) {
  const key = 'role/' + date + '/' + group + '/' + side;
  const shared = schedule?.sharedAnnotations;
  const manual = schedule?.localDutyEdits?.[key] || shared?.snapshot?.entries[key]
    || shared?.pending.some(batch => batch.changes[key]);
  if (!manual) return publishedPatrolRole(rules, group, side, date, present, row);
  if (!row) return undefined;
  const base = normalizeRolePersonOrder(schedule?.sourceRoles ?? []).find(r => r.date === date && r.group === group && roleShiftCategory(r.shiftType) === side);
  const auto = publishedPatrolRole(rules, group, side, date, present, base);
  if (!auto) return row;
  let fields = row.manualFields;
  if (!Array.isArray(fields)) {
    // 旧版缺岗位时会保存名单前两人的全部分区。仅在整套分区逐项吻合时恢复轮换。
    if (side !== 'white' || !whitePatrolRoles(base).assist.length || whitePatrolRoles(row).assist.length) return row;
    const old = publishedPatrolRole(rules, group, side, date, present, undefined, true);
    const patrol = (r: DutyRoleAssignment) => r.posts.filter(p => p.zoneId && p.kind === 'patrol')
      .map(p => JSON.stringify([p.zoneId, p.name, p.person])).sort();
    if (!old || !patrol(old).length || JSON.stringify(patrol(old)) !== JSON.stringify(patrol(row))) return row;
    fields = markRoleChanges(old, row).manualFields;
    if (fields.some(f => [...old.posts, ...row.posts].some(p => p.kind === 'patrol' && postField(p) === f))) return row;
  }
  const fixed = new Set(fields);
  return {
    ...auto, manualFields: fields,
    leader: fixed.has('leader') ? row.leader : auto.leader,
    leaderLabel: fixed.has('leaderLabel') ? row.leaderLabel : auto.leaderLabel,
    posts: [...auto.posts.filter(p => !fixed.has(postField(p))), ...row.posts.filter(p => fixed.has(postField(p)))],
  };
}
