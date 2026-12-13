import { useMemo, useState } from 'react';
import type { DutyRules, DutySchedule, DutyShift } from '../types';
import { publishedPatrolRole } from '../utils/dutyRuleInference';
import { calendarDays, calendarGroups, dutyPeople, dutySections, formatDate, weeklyPlan } from '../utils/dutyCalendar';
import { normalizeRolePersonOrder, roleShiftCategory } from '../utils/dutyRoleEdits';
import { isRestShiftText } from '../utils/dutyParsers/shared';
import { DutyHeading, DutyPersonChip } from './DutyPeople';
import { DutyCalendarDay } from './DutyCalendarDay';
import { dutyTagColorCss, resolvePalette } from '../utils/dutyTagColors';

type Schedule = Pick<DutySchedule, 'shifts' | 'roles' | 'drills' | 'tagColors' | 'sharedAnnotations' | 'localDutyEdits'>;

function indexSchedule(schedule: Schedule) {
  const days = new Map<string, DutyShift[]>();
  const working = new Map<string, DutyShift[]>();
  for (const shift of schedule.shifts) {
    if (!shift.group) continue;
    if (!days.has(shift.date)) days.set(shift.date, []);
    days.get(shift.date)!.push(shift);
    if (isRestShiftText(shift.tasks[0])) continue;
    if (!working.has(shift.date)) working.set(shift.date, []);
    working.get(shift.date)!.push(shift);
  }
  const groups = calendarGroups(working);
  const roles = normalizeRolePersonOrder(schedule.roles ?? []);
  for (const role of roles) {
    if (!working.has(role.date) && role.group) {
      const list = groups.get(role.date) ?? [];
      if (!list.includes(role.group)) groups.set(role.date, [...list, role.group]);
    }
  }
  const dates = [...new Set([...groups.keys(), ...roles.map(role => role.date)])].sort();
  return { days, groups, roles, dates };
}

const weekdays = ['日', '一', '二', '三', '四', '五', '六'];

export default function DutyPatrolPreview({ rules, schedule, expanded }: {
  rules: DutyRules; schedule: Schedule; expanded?: boolean;
}) {
  const { days, groups, roles, dates } = useMemo(() => indexSchedule(schedule), [schedule]);
  const today = formatDate(new Date());
  const [date, select] = useState(() => dates.find(d => d >= today) ?? dates.at(-1) ?? today);
  const [month, setMonth] = useState(true);
  const selected = new Date(date + 'T00:00:00');
  const year = selected.getFullYear();
  const m = selected.getMonth();
  const cells = calendarDays(month, date, year, m, today);
  const sections = dutySections(days.get(date) ?? [], roles, date);
  const plan = weeklyPlan({ weekDrills: rules.drills.filter(d => d.week), drills: schedule.drills }, date);
  const weights = new Map(rules.zones.map(zone => [zone.id, zone.weight ?? 1]));
  function page(delta: number) {
    const day = selected.getDate();
    select(formatDate(month
      ? new Date(year, m + delta, Math.min(day, new Date(year, m + delta + 1, 0).getDate()))
      : new Date(year, m, day + delta * 7)));
  }
  const palette = dutyTagColorCss(resolvePalette(schedule.tagColors))
    .replace(':root', '.duty-preview').replace('.dark', ':is(.dark, [data-theme="dark"]) .duty-preview');
  return (
    <details open={expanded} className="duty-preview rounded-xl bg-white p-3 text-sm dark:bg-gray-800 dark:text-gray-100">
      <summary>值班表预览</summary>
      <style>{palette}</style>
      <div className="preview-month">
        <button type="button" aria-label={month ? '上个月' : '上一周'} onClick={() => page(-1)}>‹</button>
        <strong>{year} 年 {m + 1} 月</strong>
        <button type="button" aria-label={month ? '下个月' : '下一周'} onClick={() => page(1)}>›</button>
        <button type="button" onClick={() => select(today)}>今天</button>
        <button type="button" onClick={() => setMonth(!month)}>{month ? '收起月历' : '展开整月'}</button>
      </div>
      <div className="preview-calendar">
        {weekdays.map(d => <span key={d}>{d}</span>)}
        {cells.map((cell, i) => cell
          ? <DutyCalendarDay key={cell.date} cell={cell} index={i} todayStr={today} selectedDate={date}
              groups={groups.get(cell.date) ?? []} hasDuty={groups.has(cell.date)}
              handlers={{ onClick: () => select(cell.date) }} />
          : <span key={i} />)}
      </div>
      <div className="preview-date"><strong>{date}　星期{weekdays[selected.getDay()]}</strong><small>草稿预览 · 只读</small></div>
      {sections.length === 0 && <p>当天暂无排班</p>}
      {sections.map(sec => {
        const group = sec.onDutyGroup;
        const side = sec.shiftType;
        const matches = roles.filter(r => r.date === date && r.group === group);
        const original = matches.find(r => roleShiftCategory(r.shiftType) === side) ?? (matches.length === 1 ? matches[0] : undefined);
        const present = sec.members.length ? sec.members.filter(member => member.origin !== 'rest')
          .map(member => member.shift.personInCharge?.trim() ?? '').filter(Boolean) : undefined;
        const key = `role/${date}/${group}/${side}`;
        const shared = schedule.sharedAnnotations;
        const manual = schedule.localDutyEdits?.[key] || shared?.snapshot?.entries[key]
          || shared?.pending.some(batch => batch.changes[key]);
        const role = manual ? original : publishedPatrolRole(rules, group, side, date, present, original);
        const people = dutyPeople(sec, role, rules);
        const drills = schedule.drills?.filter(d => d.date === date && d.group === group);
        return <section key={group + side} className={`duty-detail-section duty-detail-section--${group || 'L'}`}
          style={{ padding: 12, borderRadius: 10, marginTop: 10 }}>
          <DutyHeading group={group} isNight={side === 'night'} shiftLabel={side === 'night' ? '夜班' : '白班'} />
          <div className="duty-people">
            {people.map(person => <DutyPersonChip key={person.name} person={person} rules={rules} side={side} />)}
          </div>
          {drills?.map((d, i) => <p key={i}>演练 · {d.name}</p>)}
          <details className="patrol-breakdown">
            <summary>查看个人权重与全部标签</summary>
            {people.map(person => {
              const total = person.tags.reduce((sum, tag) => sum + (weights.get(tag.zoneId ?? '') ?? 0), 0);
              return <p key={person.name}>{person.name} · 权重 {Number(total.toFixed(6))}　{person.tags
                .filter(t => t.kind !== 'on').map(t => t.label).join('、') || '当班'}</p>;
            })}
          </details>
        </section>;
      })}
      <details className="patrol-breakdown" open>
        <summary>本周演练 · W{plan.week}　{plan.start} 至 {plan.end}</summary>
        {plan.items.length === 0 && <p>本周暂无演练</p>}
        {plan.items.map((item, i) => <p key={i}>{item.name} {item.scene}</p>)}
      </details>
    </details>
  );
}
