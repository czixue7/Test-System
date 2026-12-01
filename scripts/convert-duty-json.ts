/**
 * 把值班表 Excel 转成应用可直接导入 / 从服务台下载的 JSON。
 *
 * 复用与本地导入同一个 Excel 解析器，输出的 JSON 再喂给 JSON 解析器能得到同样的
 * 班次、岗位划分与演练，避免两份解析逻辑产生差异。
 * 另外合并《应急演练场景》工作簿「演练排期」表里的演练安排（排班表里没有这部分）。
 *
 * 用法：npx tsx scripts/convert-duty-json.ts [xlsx 路径] [输出 json 路径] [演练场景表路径]
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { parseDutyExcelFile, parseJsonDutyText } from '../src/utils/dutyParsers';
import type { DutyDrill, DutySchedule, JsonDutyScheduleData } from '../src/types';

const DEFAULT_SOURCE = path.join('Question_bank', 'private', '.source', '排班表.xlsx');
const DEFAULT_SCENARIO = path.join('Question_bank', 'private', '字节跳动数据中心应急演练场景.xlsx');
const DRILL_SCHEDULE_SHEET = '演练排期';

/** 「11/27白」这类单元格转成完整日期，跨年时按排班表首年推进一年 */
const parseSlotDate = (raw: string, baseYear: number, baseMonth: number) => {
  const matched = String(raw ?? '').match(/(\d{1,2})\s*[/月]\s*(\d{1,2})/);
  if (!matched) return null;
  const month = Number(matched[1]);
  const day = Number(matched[2]);
  if (!month || !day) return null;
  const year = month < baseMonth ? baseYear + 1 : baseYear;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

/** 读取《应急演练场景》里「演练排期」表：每行一个场景，列头是日期+班次，单元格是班组 */
const parseDrillSchedule = async (
  file: string,
  schedule: Omit<DutySchedule, 'id' | 'createdAt' | 'updatedAt'>
): Promise<DutyDrill[]> => {
  const book = XLSX.read(new Uint8Array(await readFile(file)), { type: 'buffer' });
  const sheet = book.Sheets[DRILL_SCHEDULE_SHEET];
  if (!sheet) return [];
  const rows = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, raw: false, defval: '' });
  const dateRow = rows[2] ?? [];
  const firstDate = schedule.shifts[0]?.date;
  const baseYear = firstDate ? Number(firstDate.slice(0, 4)) : new Date().getFullYear();
  const baseMonth = firstDate ? Number(firstDate.slice(5, 7)) : 1;
  const drills: DutyDrill[] = [];
  for (const row of rows.slice(3)) {
    const name = String(row[1] ?? '').trim();
    if (!name) continue;
    for (let column = 2; column < row.length; column += 1) {
      const group = String(row[column] ?? '').trim();
      if (!group) continue;
      const date = parseSlotDate(String(dateRow[column] ?? ''), baseYear, baseMonth);
      if (!date) continue;
      drills.push({ date, group, name });
    }
  }
  return drills;
};

const cleaned = (value?: string) => {
  const text = String(value ?? '').trim();
  return text ? text : undefined;
};

const toJsonData = (schedule: Omit<DutySchedule, 'id' | 'createdAt' | 'updatedAt'>): JsonDutyScheduleData => ({
  name: schedule.name,
  description: schedule.description,
  shifts: schedule.shifts.map((shift) => ({
    date: shift.date,
    shiftType: shift.shiftType,
    startTime: shift.startTime,
    endTime: shift.endTime,
    tasks: shift.tasks,
    personInCharge: cleaned(shift.personInCharge),
    notes: shift.notes,
    group: shift.group,
  })),
  // 配色由表自己携带，Excel 里没有这部分，重新转换时沿用旧文件里的定义
  tagColors: schedule.tagColors,
  drills: schedule.drills,
  weekDrills: schedule.weekDrills,
  roles: schedule.roles,
});

/** 只有三个字段的比对摘要，用于确认 JSON 与 Excel 解析结果一致 */
const summary = (schedule: Omit<DutySchedule, 'id' | 'createdAt' | 'updatedAt'>) => ({
  shifts: schedule.shifts.length,
  roles: schedule.roles?.length ?? 0,
  drills: schedule.drills?.length ?? 0,
  weekDrills: schedule.weekDrills?.length ?? 0,
  people: new Set([
    ...schedule.shifts.map((s) => s.personInCharge).filter(Boolean),
    ...(schedule.roles ?? []).flatMap((r) => [r.leader, ...r.posts.map((p) => p.person)]).filter(Boolean),
  ]).size,
});

async function main() {
  const source = process.argv[2] ?? DEFAULT_SOURCE;
  const target = process.argv[3] ?? source.replace(/\.xlsx?$/i, '.json');
  const scenarioFile = process.argv[4] ?? DEFAULT_SCENARIO;
  const bytes = await readFile(source);
  const { schedule } = await parseDutyExcelFile(new File([new Uint8Array(bytes)], path.basename(source)));

  const extra = existsSync(scenarioFile) ? await parseDrillSchedule(scenarioFile, schedule) : [];
  extra.sort((a, b) => a.date.localeCompare(b.date) || a.group.localeCompare(b.group));
  // 排班表自带的演练全部保留，「演练排期」只做并集补入（同日期同班组同名称才视为重复）
  const drills = [...(schedule.drills ?? [])];
  const seen = new Set(drills.map((drill) => `${drill.date}|${drill.group}|${drill.name}`));
  let added = 0;
  for (const drill of extra) {
    const key = `${drill.date}|${drill.group}|${drill.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    drills.push(drill);
    added += 1;
  }
  drills.sort((a, b) => a.date.localeCompare(b.date) || a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
  if (extra.length) {
    const range = `${extra[0].date} ~ ${extra[extra.length - 1].date}`;
    console.log(`演练场景表: ${scenarioFile}（排期 ${extra.length} 条，补入 ${added} 条，区间 ${range}）`);
  } else {
    console.log(`跳过演练场景表（不存在或缺「${DRILL_SCHEDULE_SHEET}」表）: ${scenarioFile}`);
  }

  // Excel 里没有配色定义：沿用已有 JSON 里手工维护的 tagColors，避免重新转换时丢色
  const previous = existsSync(target)
    ? (JSON.parse(await readFile(target, 'utf8')) as JsonDutyScheduleData).tagColors
    : undefined;
  const merged = { ...schedule, drills, tagColors: previous };
  const data = toJsonData(merged);
  const json = `${JSON.stringify(data, null, 2)}\n`;
  await writeFile(target, json, 'utf8');

  // 回读校验：输出的 JSON 必须解析出与 Excel 相同的班次 / 岗位 / 演练
  const { schedule: reparsed } = parseJsonDutyText(json, path.basename(target));
  const before = summary(merged);
  const after = summary(reparsed);
  const same = JSON.stringify(before) === JSON.stringify(after)
    && JSON.stringify(merged.shifts.map((s) => [s.date, s.shiftType, s.personInCharge ?? '', s.group ?? '', s.tasks.join('|')]))
      === JSON.stringify(reparsed.shifts.map((s) => [s.date, s.shiftType, s.personInCharge ?? '', s.group ?? '', s.tasks.join('|')]));

  console.log(`源文件: ${source}`);
  console.log(`输出:   ${target} (${(Buffer.byteLength(json) / 1024).toFixed(1)} KB)`);
  console.log(`Excel 解析: ${JSON.stringify(before)}`);
  console.log(`JSON 回读: ${JSON.stringify(after)}`);
  console.log(same ? 'OK: JSON 与 Excel 解析结果一致' : '警告: JSON 回读与 Excel 解析结果不一致');
  if (!same) process.exitCode = 1;
}

main().catch((error) => {
  console.error('转换失败:', error);
  process.exit(1);
});
