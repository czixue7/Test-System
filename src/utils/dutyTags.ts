// 标签类型：值班长 → 巡检区域 → 保洁 → 做表 → 休息 → 跨组/交换。
export type DutyTagKind = 'leader' | 'patrol' | 'cleaning' | 'report' | 'rest' | 'cross' | 'swap' | 'on';

export interface DutyTagPerson {
  name: string;
  tags: Array<{ label: string; kind: DutyTagKind; zoneId?: string }>;
}



// 同类型标签固定在同一位置，不随表格列序或写入顺序变化。
const TAG_RANK: Record<DutyTagKind, number> = {
  leader: 0, patrol: 1, cleaning: 2, report: 3, rest: 4, cross: 5, swap: 6, on: 7,
};

export const sortDutyTags = <T extends { kind: DutyTagKind; zoneId?: string }>(tags: T[]): T[] =>
  [...tags].sort((a, b) => TAG_RANK[a.kind] - TAG_RANK[b.kind]);
