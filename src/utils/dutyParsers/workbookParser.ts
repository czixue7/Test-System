/**
 * Excel 工作簿协调解析器
 * 遍历工作簿中的每个工作表，交给匹配的工作表解析器处理（一种表格解析方式对应一个解析器文件），
 * 汇总为一次导入结果。
 *
 * 解析顺序很重要：演练表 → 岗位表 → 矩阵排班表。
 *   - 演练表的「日期」行是连续数字（1..31），会被矩阵表误判，故必须先识别演练表；
 *   - 岗位表以「日期 + 值班长」同行为特征（巡检区域 / 做表 / 休息等标签列）；
 *   - 两者都不匹配且含日期表头行的才是矩阵排班表；
 *   - 「规律提取」等说明表不匹配任何解析器，自动跳过。
 */
import * as XLSX from 'xlsx';
import { DutyDrill, DutyRoleAssignment, DutyShift, DutyWeekDrill } from '../../types';
import { DutyParseResult, DutySheetParser, SheetParseContext } from './types';
import { drillTableParser, parseDrillSheet } from './drillTableParser';
import { isWeekDrillSheet, parseWeekDrillSheet } from './weekDrillParser';
import { roleTableParser } from './roleTableParser';
import { matrixTableParser } from './matrixTableParser';
import { continueDutyRoles, fillFullYear } from '../dutyForecast';

// 顺序即优先级
export const sheetParsers: DutySheetParser[] = [
  drillTableParser,
  roleTableParser,
  matrixTableParser
];

export function findSheetParser(ctx: SheetParseContext): DutySheetParser | undefined {
  return sheetParsers.find((p) => p.canHandle(ctx));
}

/**
 * 解析排班表 Excel 文件（支持多 sheet、多种日期表头格式、多段式表头）
 * @param file 上传的 .xlsx/.xls 文件
 */
export async function parseDutyExcelFile(file: File): Promise<DutyParseResult> {
  const buffer = await file.arrayBuffer();
  const wb = XLSX.read(buffer, { type: 'array', cellDates: false });

  const allShifts: DutyShift[] = [];
  const allDrills: DutyDrill[] = [];
  const yearDrills: DutyWeekDrill[] = [];
  const allRoles: DutyRoleAssignment[] = [];
  const personSet = new Set<string>();
  const shiftCountByType: Record<string, number> = {};
  const parsedSheets: string[] = [];
  let minDateStr = '';
  let maxDateStr = '';

  const defaultYear = new Date().getFullYear();
  const defaultMonth = new Date().getMonth() + 1;
  const baseName = file.name.replace(/\.xlsx?$/i, '');

  // 演练表候选：多张时取最后一张（通常为最新版本，避免历史版本重复合并）
  const drillCandidates: Array<{ sheetName: string; rows: any[][] }> = [];
  // 年度计划表候选（以周为列，每周 1-2 项，不区分班组）
  const weekDrillCandidates: Array<{ sheetName: string; rows: any[][] }> = [];

  // 遍历所有工作表
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    const rows: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false });
    if (!rows.length) continue;

    const ctx: SheetParseContext = { rows, sheetName, defaultYear, defaultMonth };

    // 年度计划表（以周 W1..W53 为列）：先于其他解析器识别，交给周演练解析
    if (isWeekDrillSheet(rows)) {
      weekDrillCandidates.push({ sheetName, rows });
      continue;
    }

    const parser = findSheetParser(ctx);
    if (!parser) continue; // 非排班/岗位/演练表（如「规律提取」），跳过

    // 演练表：延后统一处理（收集所有被识别为演练表的 sheet，取最后一张避免历史版本重复合并）
    if (parser.id === drillTableParser.id) {
      drillCandidates.push({ sheetName, rows });
      continue;
    }

    const out = parser.parse(ctx);

    if (out.shifts.length > 0) {
      for (const s of out.shifts) {
        allShifts.push(s);
        if (!minDateStr || s.date < minDateStr) minDateStr = s.date;
        if (!maxDateStr || s.date > maxDateStr) maxDateStr = s.date;
      }
      for (const [k, v] of Object.entries(out.shiftCountByType)) {
        shiftCountByType[k] = (shiftCountByType[k] || 0) + v;
      }
      parsedSheets.push(sheetName);
    }

    if (out.roles.length > 0) {
      allRoles.push(...out.roles);
      parsedSheets.push(`${sheetName}(岗位)`);
    }

    for (const p of out.people) personSet.add(p);
  }

  // 解析演练计划 sheet：多张表头相似时取解析出演练条数最多的一张，
  // 条数相同再取靠后的（通常为最新版本），避免「周演练 / 日期明细」等派生表覆盖主表。
  if (drillCandidates.length > 0) {
    // 年份与排班保持一致（排班按首条班次日期推算），避免排班年份 ≠ 当前年份时
    // 演练日期推算到当前年份，导致「日期匹配不上 → 演练不显示」
    const drillYear = Number(allShifts[0]?.date?.slice(0, 4)) || defaultYear;
    let best: { sheetName: string; drills: DutyDrill[] } | null = null;
    for (const candidate of drillCandidates) {
      const drills = parseDrillSheet(candidate.rows, drillYear);
      if (!best || drills.length >= best.drills.length) {
        best = { sheetName: candidate.sheetName, drills };
      }
    }
    if (best && best.drills.length > 0) {
      allDrills.push(...best.drills);
      parsedSheets.push(`${best.sheetName}(演练)`);
    }
  }

  // 解析年度计划表：取解析出周演练条数最多的一张（同名多版本时取最新）
  if (weekDrillCandidates.length > 0) {
    const year = Number(allShifts[0]?.date?.slice(0, 4)) || defaultYear;
    let best: { sheetName: string; drills: DutyWeekDrill[] } | null = null;
    for (const candidate of weekDrillCandidates) {
      const drills = parseWeekDrillSheet(candidate.rows, year);
      if (!best || drills.length >= best.drills.length) best = { sheetName: candidate.sheetName, drills };
    }
    if (best && best.drills.length > 0) {
      yearDrills.push(...best.drills);
      parsedSheets.push(`${best.sheetName}(年度计划)`);
    }
  }

  if (allShifts.length === 0 && allRoles.length === 0) {
    throw new Error('未在文件中识别到任何排班数据');
  }

  // 自动预测值班排表，填满这一年（值班表只是参考，推算全年 1-12 月）
  if (allShifts.length > 0) {
    const year = Number(allShifts[0].date.slice(0, 4)) || defaultYear;
    try {
      const fullYearShifts = fillFullYear(allShifts, year);
      if (fullYearShifts.length > 0) {
        allShifts.push(...fullYearShifts);
        for (const s of fullYearShifts) {
          if (!minDateStr || s.date < minDateStr) minDateStr = s.date;
          if (!maxDateStr || s.date > maxDateStr) maxDateStr = s.date;
        }
        // 岗位划分同步延续到推算出的未来班次（白班 / 夜班），避免出现有班次却没有做表/休息
        allRoles.push(...continueDutyRoles(allRoles, fullYearShifts));
      }
    } catch (err) {
      console.warn('[dutyParser] 全年排班推算失败，保留原始排班:', err);
    }
  }

  const dateRange = minDateStr && maxDateStr ? `${minDateStr} ~ ${maxDateStr}` : '';

  return {
    schedule: {
      name: baseName,
      description: `Excel 导入：${parsedSheets.length} 个工作表（${parsedSheets.join('、')}），${personSet.size} 人`,
      shifts: allShifts,
      drills: allDrills.length > 0 ? allDrills : undefined,
      weekDrills: yearDrills.length > 0 ? yearDrills : undefined,
      roles: allRoles.length > 0 ? allRoles : undefined
    },
    preview: {
      totalPeople: personSet.size,
      totalDays: new Set(allShifts.map(s => s.date)).size,
      totalShifts: allShifts.length,
      totalDrills: allDrills.length,
      totalWeekDrills: yearDrills.length,
      dateRange,
      shiftDistribution: shiftCountByType
    }
  };
}
