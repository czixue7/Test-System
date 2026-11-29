/**
 * 年度演练计划表解析器
 * 解析「2026年度 D07 培训-演练年度计划」这类以「周」为列的矩阵表：
 *   R2  表头：专业 | 演练名称 | 演练场景 | 演练类型 | 频次 | 范围 | EOP | 1月份 | ...
 *   R3  周次行：… | W1 | W2 | W3 | W4 | …（全表共 53 列，跨 12 个月）
 *   R4+ 数据行：电气 | 机柜/机列单/双路掉电 | … | ● |   |   | …（● = 该周开展该演练）
 *
 * 与「演练抽检计划」（日期 + 班组 → 演练名称）不同，这里只回答「某一周要练什么」，
 * 每周普遍 1-2 项，不区分班组。
 */
import { DutyWeekDrill } from '../../types';

// 定位周次行（同一行出现多个 W1..W53）
function findWeekRow(rows: any[][]): { rowIdx: number; cols: Array<{ colIdx: number; week: number }> } | null {
  for (let r = 0; r < Math.min(12, rows.length); r++) {
    const cols: Array<{ colIdx: number; week: number }> = [];
    const row = rows[r] || [];
    for (let c = 0; c < row.length; c++) {
      const m = String(row[c] ?? '').trim().match(/^W(\d{1,2})$/);
      if (m) cols.push({ colIdx: c, week: parseInt(m[1], 10) });
    }
    if (cols.length >= 10) return { rowIdx: r, cols };
  }
  return null;
}

// 定位「周次 | … | 演练名称」按行排列的表头（排班表内「2026年度周演练」派生表）
function findWeekColumnRow(rows: any[][]): { rowIdx: number; weekCol: number; nameCol: number; sceneCol: number; majorCol: number } | null {
  for (let r = 0; r < Math.min(6, rows.length); r++) {
    const row = rows[r] || [];
    let weekCol = -1;
    let nameCol = -1;
    let sceneCol = -1;
    let majorCol = -1;
    for (let c = 0; c < row.length; c++) {
      const s = String(row[c] ?? '').trim();
      if (weekCol < 0 && s === '周次') weekCol = c;
      if (nameCol < 0 && s.includes('演练名称')) nameCol = c;
      if (sceneCol < 0 && s.includes('场景') && !s.includes('类型')) sceneCol = c;
      if (majorCol < 0 && s === '专业') majorCol = c;
    }
    if (weekCol >= 0 && nameCol >= 0) return { rowIdx: r, weekCol, nameCol, sceneCol, majorCol };
  }
  return null;
}

// 该行是否属于年度计划表（矩阵式周列，或「周次 + 演练名称」按行）
export function isWeekDrillSheet(rows: any[][]): boolean {
  if (findWeekColumnRow(rows)) return true;
  if (!findWeekRow(rows)) return false;
  return rows.some((row, r) => r < 12 && (row || []).some(c => String(c ?? '').includes('演练名称')));
}

// ISO 周 → 该周周一/周五日期字符串
function weekRangeOf(year: number, week: number): { start: string; end: string } {
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const week1Monday = new Date(jan4);
  week1Monday.setUTCDate(jan4.getUTCDate() - jan4Day + 1);
  const monday = new Date(week1Monday);
  monday.setUTCDate(week1Monday.getUTCDate() + (week - 1) * 7);
  const friday = new Date(monday);
  friday.setUTCDate(monday.getUTCDate() + 4);
  const fmt = (d: Date) =>
    `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  return { start: fmt(monday), end: fmt(friday) };
}

/**
 * 解析年度计划表为「周 → 演练名称」列表。
 * 支持两种表结构：
 *   1. 矩阵式：周次为列（W1..W53），单元格 ● 表示该周开展该演练；
 *   2. 按行：每行一条「周次 + 演练名称」（排班表内的派生表）。
 * 同名演练在多周出现时按周各记一条；同一周内重复的名称只保留一次。
 * @param rows sheet 二维数组
 * @param defaultYear 年份（周起始日按该年的 ISO 周推算）
 */
export function parseWeekDrillSheet(rows: any[][], defaultYear: number): DutyWeekDrill[] {
  const result: DutyWeekDrill[] = [];
  const seen = new Set<string>();
  const push = (week: number, name: string, scene?: string, major?: string) => {
    // 同一周内「同名 + 同场景」只记一次；同名不同场景是要分开列的
    const key = `${week}|${name}|${scene ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({ week, ...weekRangeOf(defaultYear, week), name, scene: scene || undefined, major: major || undefined });
  };
  const text = (v: any) => String(v ?? '').replace(/\s+/g, ' ').trim();

  // 结构 2：按行（周次列 + 演练名称列）
  const colHeader = findWeekColumnRow(rows);
  if (colHeader) {
    let lastMajor = '';
    let lastName = '';
    for (let r = colHeader.rowIdx + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const wm = text(row[colHeader.weekCol]).match(/^W(\d{1,2})$/);
      // 原表「专业」「演练名称」多为合并单元格，只在首行有值，其余行沿用上一行的名称
      const major = colHeader.majorCol >= 0 ? text(row[colHeader.majorCol]) : '';
      if (major) lastMajor = major;
      const name = text(row[colHeader.nameCol]);
      if (name) lastName = name;
      if (!wm || !lastName) continue;
      push(
        parseInt(wm[1], 10),
        lastName,
        colHeader.sceneCol >= 0 ? text(row[colHeader.sceneCol]) : undefined,
        lastMajor || undefined,
      );
    }
    if (result.length > 0) return result;
  }

  // 结构 1：矩阵式（周次为列）
  const header = findWeekRow(rows);
  if (!header) return result;

  // 演练名称 / 演练场景 / 专业 列：按表头关键字定位
  let nameCol = -1;
  let sceneCol = -1;
  let majorCol = -1;
  for (let r = 0; r <= header.rowIdx; r++) {
    const row = rows[r] || [];
    for (let c = 0; c < row.length; c++) {
      const s = String(row[c] ?? '').trim();
      if (nameCol < 0 && s.includes('演练名称')) nameCol = c;
      if (sceneCol < 0 && s.includes('场景') && !s.includes('类型')) sceneCol = c;
      if (majorCol < 0 && s === '专业') majorCol = c;
    }
  }
  if (nameCol < 0) nameCol = 1;

  let lastMajor = '';
  let lastName = '';
  for (let r = header.rowIdx + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    // 合并单元格：名称/专业为空时沿用上一行
    const major = majorCol >= 0 ? text(row[majorCol]) : '';
    if (major) lastMajor = major;
    const name = text(row[nameCol]);
    if (name) lastName = name;
    if (!lastName) continue;
    const scene = sceneCol >= 0 ? text(row[sceneCol]) : undefined;
    for (const { colIdx, week } of header.cols) {
      if (text(row[colIdx]) !== '●') continue;
      push(week, lastName, scene, lastMajor || undefined);
    }
  }

  return result;
}
