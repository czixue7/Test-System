/**
 * JSON 值班表解析器
 *
 * 本地导入与在线发布版下载共用这一份逻辑，保证「Excel / 本地 JSON / 在线 JSON」
 * 三种来源解析出的班次、名单、岗位划分完全一致：
 *   - 班次：日期统一为 YYYY-MM-DD，班次类型按排班表同一套文本规则归一化
 *           （早/白 → 白班，夜/晚 → 夜班，休/请假 → 全天并保留原文本）
 *   - 名单：班次负责人 + 岗位划分的值班长与巡检 / 做表 / 休息人员全部计入
 *   - 岗位：巡检区域 / 做表 / 休息 标签保留，白夜班归属归一化
 *   - 全年：与 Excel 一致，按已有班次推算 1-12 月并延续岗位划分
 */
import {
  DutyDrill, DutyRoleAssignment, DutyRolePost, DutySchedule, DutyShift, DutyTagColors, DutyWeekDrill, JsonDutyScheduleData,
} from '../../types';
import { DutyParseResult } from './types';
import { formatDateStr, mapShiftTextToType } from './shared';
import { dutyPostKind } from '../dutyRoleEdits';
import { continueDutyRoles, fillFullYear } from '../dutyForecast';

type DutyScheduleData = Omit<DutySchedule, 'id' | 'createdAt' | 'updatedAt'>;

const newShiftId = () => `json-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

/** 日期统一成 YYYY-MM-DD，兼容 2026/9/17、2026年9月17日、ISO 时间戳；缺年份时按 defaultYear 补全 */
export function normalizeDutyDate(value: unknown, defaultYear = new Date().getFullYear()): string | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const full = text.match(/^(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})/);
  if (full) return formatDateStr(Number(full[1]), Number(full[2]), Number(full[3]));
  const monthDay = text.match(/^(\d{1,2})\s*[-/月.]\s*(\d{1,2})\s*日?$/);
  if (monthDay) return formatDateStr(defaultYear, Number(monthDay[1]), Number(monthDay[2]));
  const ts = Date.parse(text);
  if (Number.isNaN(ts)) return null;
  const date = new Date(ts);
  return formatDateStr(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

function normalizeShifts(raw: JsonDutyScheduleData['shifts'], defaultYear: number): DutyShift[] {
  return (Array.isArray(raw) ? raw : []).flatMap((s) => {
    if (!s) return [];
    const date = normalizeDutyDate(s.date, defaultYear);
    if (!date) return [];
    return [{
      id: newShiftId(),
      date,
      // 与表格解析同一套规则，避免「早班 / 夜班」这类中文原样入库导致白夜班判定失效
      shiftType: mapShiftTextToType(String(s.shiftType ?? '')) ?? 'allday',
      startTime: s.startTime,
      endTime: s.endTime,
      tasks: Array.isArray(s.tasks) ? s.tasks.map(String) : s.tasks ? [String(s.tasks)] : [],
      personInCharge: String(s.personInCharge ?? '').trim() || undefined,
      notes: s.notes,
      group: String(s.group ?? '').trim(),
    }];
  });
}

function normalizeRoles(raw: JsonDutyScheduleData['roles'], defaultYear: number): DutyRoleAssignment[] {
  return (Array.isArray(raw) ? raw : []).flatMap((r) => {
    if (!r) return [];
    const date = normalizeDutyDate(r.date, defaultYear);
    if (!date) return [];
    const posts: DutyRolePost[] = (Array.isArray(r.posts) ? r.posts : []).flatMap((post) => {
      const name = String(post?.name ?? '').trim();
      const person = String(post?.person ?? '').trim();
      // 岗位名可以留空：只要填写了姓名就保留在名单中。
      if (!person) return [];
      // 名称决定标签类型；旧数据里的 kind 可能把「保洁(x/n)」笼统写成 patrol，统一按名称重新识别。
      return [{ name, person, kind: name ? dutyPostKind(name) : undefined }];
    });
    const leader = String(r.leader ?? '').trim() || undefined;
    const group = String(r.group ?? '').trim();
    if (!group && !leader && posts.length === 0) return [];
    return [{
      date,
      group,
      // 岗位划分只区分白/夜班；缺省沿用旧表的夜班默认值
      shiftType: mapShiftTextToType(String(r.shiftType ?? '')) ?? 'night',
      leader,
      leaderLabel: r.leaderLabel,
      posts,
    }];
  });
}

function normalizeDrillBadge(raw: unknown): DutyDrill['badge'] {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  const text = String(value.text ?? '').trim();
  const color = String(value.color ?? '').trim();
  const border = String(value.border ?? '').trim();
  const background = String(value.background ?? '').trim();
  const hex = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
  if (!text || !hex.test(color) || !hex.test(border) || !hex.test(background)) return undefined;
  return { text, color, border, background };
}

function normalizeDrills(raw: JsonDutyScheduleData['drills'], defaultYear: number): DutyDrill[] {
  return (Array.isArray(raw) ? raw : []).flatMap((d) => {
    const date = normalizeDutyDate(d?.date, defaultYear);
    const name = String(d?.name ?? '').trim();
    if (!date || !name) return [];
    const badge = normalizeDrillBadge(d?.badge);
    const scene = String(d?.scene ?? '').trim();
    return [{ date, group: String(d?.group ?? '').trim(), name, ...(badge ? { badge } : {}), ...(scene ? { scene } : {}) }];
  });
}

/** 校验并清洗表格自带的标签配色：只保留合法的十六进制颜色 */
function normalizeTagColors(raw?: DutyTagColors): DutyTagColors | undefined {
  const hex = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
  const clean = (group?: Record<string, { color?: string; border?: string; background?: string }>) => {
    if (!group || typeof group !== 'object') return undefined;
    const out: Record<string, { color: string; border: string; background: string }> = {};
    for (const [key, value] of Object.entries(group)) {
      if (!value || typeof value !== 'object') continue;
      const color = String(value.color ?? '').trim();
      const border = String(value.border ?? '').trim();
      const background = String(value.background ?? '').trim();
      if (!hex.test(color) || !hex.test(border) || !hex.test(background)) continue;
      out[key] = { color, border, background };
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const light = clean(raw?.light);
  const dark = clean(raw?.dark);
  if (!light && !dark) return undefined;
  return { ...(light ? { light } : {}), ...(dark ? { dark } : {}) };
}

function normalizeWeekDrills(raw?: DutyWeekDrill[]): DutyWeekDrill[] {
  return (Array.isArray(raw) ? raw : []).flatMap((d) => {
    const week = Number(d?.week);
    const name = String(d?.name ?? '').trim();
    if (!Number.isFinite(week) || week < 1 || week > 53 || !name) return [];
    return [{
      week,
      start: String(d?.start ?? ''),
      end: String(d?.end ?? ''),
      name,
      scene: d?.scene ? String(d.scene) : undefined,
      major: d?.major ? String(d.major) : undefined,
    }];
  });
}

/**
 * 把 JSON 数据转成与 Excel 导入一致的完整值班表。
 * @param data 原始 JSON 数据
 * @param fallbackName 数据里没有名称时使用的表名
 * @param defaultYear 日期缺年份时使用的年份
 */
export function parseJsonDutyData(
  data: JsonDutyScheduleData,
  fallbackName: string,
  defaultYear = new Date().getFullYear(),
): DutyParseResult {
  // 与 Excel 一致：只要有班次、岗位或演练任一类数据即可导入，
  // 名单（岗位划分）单独存在时也能正常解析。
  const hasContent = Array.isArray(data?.shifts) || Array.isArray(data?.roles)
    || Array.isArray(data?.drills) || Array.isArray(data?.weekDrills);
  if (!data || !hasContent) throw new Error('缺少 shifts 字段');

  let shifts = normalizeShifts(data.shifts, defaultYear);
  let roles = normalizeRoles(data.roles, defaultYear);
  const drills = normalizeDrills(data.drills, defaultYear);
  const weekDrills = normalizeWeekDrills(data.weekDrills);

  // 与 Excel 一致：按已有班次推算全年，岗位划分同步延续到推算出的白班 / 夜班
  if (shifts.length > 0) {
    const year = Number(shifts[0].date.slice(0, 4)) || defaultYear;
    try {
      const fullYearShifts = fillFullYear(shifts, year);
      if (fullYearShifts.length > 0) {
        shifts = [...shifts, ...fullYearShifts];
        roles = [...roles, ...continueDutyRoles(roles, fullYearShifts)];
      }
    } catch (err) {
      console.warn('[dutyJson] 全年排班推算失败，保留原始排班:', err);
    }
  }

  // 名单：班次负责人 + 岗位划分的值班长与巡检 / 做表 / 休息人员
  const people = new Set<string>();
  for (const s of shifts) if (s.personInCharge) people.add(s.personInCharge);
  for (const r of roles) {
    if (r.leader) people.add(r.leader);
    for (const post of r.posts) people.add(post.person);
  }

  const shiftDistribution: Record<string, number> = {};
  for (const s of shifts) shiftDistribution[s.shiftType] = (shiftDistribution[s.shiftType] || 0) + 1;
  const dates = shifts.map((s) => s.date).sort();

  const schedule: DutyScheduleData = {
    name: String(data.name ?? '').trim() || fallbackName,
    description: data.description || `JSON 导入（${people.size} 人，${roles.length} 条岗位划分）`,
    shifts,
    drills: drills.length > 0 ? drills : undefined,
    weekDrills: weekDrills.length > 0 ? weekDrills : undefined,
    roles: roles.length > 0 ? roles : undefined,
    // 表格自带的标签配色原样带上；未配置时保持 undefined，由软件内置配色兜底
    tagColors: normalizeTagColors(data.tagColors),
  };

  return {
    schedule,
    preview: {
      totalPeople: people.size,
      totalDays: new Set(dates).size,
      totalShifts: shifts.length,
      totalDrills: drills.length,
      totalWeekDrills: weekDrills.length,
      dateRange: dates.length > 0 ? `${dates[0]} ~ ${dates[dates.length - 1]}` : '',
      shiftDistribution,
    },
  };
}

export function parseJsonDutyText(text: string, fileName: string): DutyParseResult {
  let data: JsonDutyScheduleData;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('JSON 格式无效');
  }
  return parseJsonDutyData(data, fileName.replace(/\.[^.]+$/, ''));
}
