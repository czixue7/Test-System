import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties } from 'react';
import type { DutyRoleAssignment, DutyRules, DutySchedule, DutyShift } from '../types';
import { balancePatrol, publishedPatrolRole, whitePatrolRoles, whitePatrolRows } from '../utils/dutyRuleInference';
import { aggregatePatrolTags, referencedLeaves } from '../utils/dutyRules';
import { calendarDays, calendarGroups, dutyPeople, dutySections, formatDate, weeklyPlan, groupDrillsByBadge } from '../utils/dutyCalendar';
import { dutyPostKind, normalizeRolePersonOrder, postLabel, roleShiftCategory, sortRolePosts } from '../utils/dutyRoleEdits';
import { isRestShiftText } from '../utils/dutyParsers/shared';
import { DutyHeading, DutyPersonChip } from './DutyPeople';
import { sortDutyTags, type DutyTagPerson } from '../utils/dutyTags';
import { DutyCalendarDay } from './DutyCalendarDay';
import { dutyTagColorCss, resolvePalette } from '../utils/dutyTagColors';

type Schedule = Pick<DutySchedule, 'shifts' | 'roles' | 'drills' | 'tagColors' | 'sharedAnnotations' | 'localDutyEdits'>;
type PreviewPerson = DutyTagPerson & { weight: number };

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
  const [tagKey, setTagKey] = useState<string | null>(null);
  const [patrolPlans, setPatrolPlans] = useState<Record<string, { selected: string[]; patrolPosts: DutyRoleAssignment['posts'] }>>({});

  useEffect(() => {
    if (!tagKey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setTagKey(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tagKey]);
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

  const sectionViews = sections.map(sec => {
    const group = sec.onDutyGroup;
    const side = sec.shiftType;
    const matches = roles.filter(r => r.date === date && r.group === group);
    const original = matches.find(r => roleShiftCategory(r.shiftType) === side) ?? (matches.length === 1 ? matches[0] : undefined);
    const present = sec.members.length ? sec.members.filter(member =>
      member.origin !== 'rest' && !isRestShiftText(member.shift.tasks[0]))
      .map(member => member.shift.personInCharge?.trim() ?? '').filter(Boolean) : undefined;
    const key = `role/${date}/${group}/${side}`;
    const shared = schedule.sharedAnnotations;
    const manual = schedule.localDutyEdits?.[key] || shared?.snapshot?.entries[key]
      || shared?.pending.some(batch => batch.changes[key]);
    const baseRole = manual ? original : publishedPatrolRole(rules, group, side, date, present, original);
    const leaderName = baseRole?.leader?.trim() ?? '';
    const patrolGroups = rules.rotation.patrolGroups ?? [];
    // 与 publishedPatrolRole 一致：值班长不参与自动巡检，未列入巡检分配的班组也不改派巡检。
    const patrolEligible = (!patrolGroups.length || patrolGroups.includes(group))
      && referencedLeaves(rules, side).length > 0;
    const canTogglePatrol = (name: string) => patrolEligible && name !== leaderName;
    const basePeople = dutyPeople(sec, baseRole, rules);
    const whiteRoles = side === 'white' ? whitePatrolRoles(original ?? baseRole) : { main: [], assist: [] };
    const displayOrder = basePeople.map(person => person.name);
    const rank = new Map(displayOrder.map((name, index) => [name, index]));
    const defaultSelected = basePeople
      .filter(person => person.tags.some(tag => tag.kind === 'patrol' && tag.label !== '辅助巡检')
        && !person.tags.some(tag => tag.kind === 'leader'))
      .map(person => person.name);
    // 与 publishedPatrolRole 的参与人顺序保持一致，确保取消后再勾回能还原原始分工。
    const roster = rules.roster.find(item => item.group === group);
    const rosterMembers = present ? (roster?.members ?? []).filter(person => present.includes(person)) : (roster?.members ?? []);
    const canonicalOrder = (present
      ? [...rosterMembers, ...present.filter(person => !rosterMembers.includes(person))]
      : rosterMembers).filter(person => person !== baseRole?.leader?.trim());
    const selectionOrder = [...canonicalOrder, ...displayOrder.filter(name => !canonicalOrder.includes(name))];
    const selectionKey = `${date}|${group}|${side}`;
    const storedPlan = patrolPlans[selectionKey];
    const selectedNames = storedPlan?.selected ?? defaultSelected;
    const basePatrolPosts = (baseRole?.posts ?? []).filter(post =>
      post.zoneId && (post.kind ?? dutyPostKind(post.name)) === 'patrol');
    const currentPatrolPosts = storedPlan?.patrolPosts ?? basePatrolPosts;
    const togglePatrol = (name: string) => {
      if (!canTogglePatrol(name)) return;
      const next = selectedNames.includes(name)
        ? selectedNames.filter(item => item !== name)
        : [...selectedNames, name];
      const order = selectionOrder.filter(person => next.includes(person));
      for (const person of next) if (!order.includes(person)) order.push(person);
      const dayDiff = (Date.parse(date) - Date.parse(rules.rotation.anchorDate || date)) / 86400000;
      const round = Number.isFinite(dayDiff) ? Math.max(0, Math.floor(dayDiff / Math.max(1, rules.rotation.groupOrder.length))) : 0;
      const rows = side === 'white'
        ? whitePatrolRows(rules, side, order, round, whiteRoles.main, whiteRoles.assist)
        : balancePatrol(rules, side, order, round, currentPatrolPosts);
      const patrolPosts: DutyRoleAssignment['posts'] = rows.flatMap(row =>
        row.tags.map((tagName, index) => ({
          person: row.person, name: tagName, kind: 'patrol' as const, zoneId: row.zoneIds[index],
        })));
      setPatrolPlans(prev => ({ ...prev, [selectionKey]: { selected: order, patrolPosts } }));
    };
    let role = baseRole;
    if (storedPlan) {
      const posts: DutyRoleAssignment['posts'] = (baseRole?.posts ?? []).filter(post =>
        post.name && ((post.kind ?? dutyPostKind(post.name)) !== 'patrol' || postLabel(post.name) === '辅助巡检'));
      posts.push(...storedPlan.patrolPosts);
      // 被移出巡检的人如果原本只有巡检标签，仍保留在名单中（空岗位名显示为当班）。
      const kept = new Set(posts.map(post => post.person.trim()));
      for (const post of baseRole?.posts ?? []) {
        const person = post.person.trim();
        if (!person || kept.has(person) || selectedNames.includes(person) || baseRole?.leader?.trim() === person) continue;
        posts.push({ person, name: '' });
        kept.add(person);
      }
      role = {
        ...baseRole, date, group, shiftType: side === 'night' ? 'night' : 'morning',
        posts: sortRolePosts(posts),
      };
    }
    const people = [...dutyPeople(sec, role, rules)].sort((a, b) =>
      (rank.get(a.name) ?? displayOrder.length) - (rank.get(b.name) ?? displayOrder.length));
    const drills = groupDrillsByBadge(schedule.drills?.filter(d => d.date === date && d.group === group) ?? []);
    const zoneOf = (label: string) => rules.shifts[side].find(tag => tag.name === label)?.zoneId;
    // 弹窗与人员标签使用同一套楼层/分支汇总规则，避免弹窗显示叶子标签而计数按汇总标签计算。
    const previewPeople = people.map(person => ({
      name: person.name,
      weight: Number(person.tags.reduce((sum, tag) => sum + (weights.get(tag.zoneId ?? '') ?? 0), 0).toFixed(6)),
      tags: sortDutyTags(aggregatePatrolTags(person.tags.filter(tag => tag.kind !== 'on'), rules.zones, zoneOf)),
    }));
    return { section: sec, group, side, selectionKey, selectionOrder, people, previewPeople, selectedNames, drills, togglePatrol, leaderName, patrolEligible, canTogglePatrol };
  });
  const activeView = tagKey ? sectionViews.find(view => view.selectionKey === tagKey) : undefined;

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
      <div className="preview-date"><strong>{date}　星期{weekdays[selected.getDay()]}</strong><small>草稿预览 · 点击人员可模拟调整巡检</small></div>
      {sectionViews.length === 0 && <p>当天暂无排班</p>}
      {sectionViews.map(view => {
        const { group, side, people, drills } = view;
        const openTagView = () => setTagKey(view.selectionKey);
        return <section key={group + side} className={`duty-detail-section duty-detail-section--${group || 'L'}`}
          style={{ padding: 12, borderRadius: 10, marginTop: 10 }}>
          <DutyHeading group={group} isNight={side === 'night'} shiftLabel={side === 'night' ? '夜班' : '白班'} />
          <div
            className={`duty-people${people.length > 0 ? ' duty-people--clickable' : ''}`}
            role={people.length > 0 ? 'button' : undefined}
            tabIndex={people.length > 0 ? 0 : undefined}
            aria-label={people.length > 0 ? `${group ? `${group} 班组` : '长白班'}${side === 'night' ? '夜班' : '白班'}人员标签，点击查看全部标签` : undefined}
            onClick={people.length > 0 ? openTagView : undefined}
            onKeyDown={people.length > 0 ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openTagView();
              }
            } : undefined}
          >
            {people.map(person => <DutyPersonChip key={person.name} person={person} rules={rules} side={side} />)}
          </div>
          {drills?.map((d, i) => (
            <p key={i} className="duty-preview-drill">
              {d.badge && (
                <span
                  className="duty-preview-drill-badge"
                  style={{ color: d.badge.color, borderColor: d.badge.border, backgroundColor: d.badge.background }}
                >{d.badge.text}</span>
              )}
              <span title={d.scene}>演练 · {d.name}</span>
            </p>
          ))}
          <details className="patrol-breakdown">
            <summary>查看个人权重与全部标签</summary>
            {people.map(person => {
              const total = person.tags.reduce((sum, tag) => sum + (weights.get(tag.zoneId ?? '') ?? 0), 0);
              const zoneOf = (label: string) => rules.shifts[side].find(tag => tag.name === label)?.zoneId;
              const labels = aggregatePatrolTags(person.tags.filter(t => t.kind !== 'on'), rules.zones, zoneOf)
                .map(t => t.label);
              return <p key={person.name}>{person.name} · 权重 {Number(total.toFixed(6))}　{labels.join('、') || '当班'}</p>;
            })}
          </details>
        </section>;
      })}
      <details className="patrol-breakdown" open>
        <summary>本周演练 · W{plan.week}　{plan.start} 至 {plan.end}</summary>
        {plan.items.length === 0 && <p>本周暂无演练</p>}
        {plan.items.map((item, i) => <p key={i}>{item.name} {item.scene}</p>)}
      </details>
      {activeView && typeof document !== 'undefined' && createPortal(
        <div className="duty-preview duty-tag-preview-overlay" onClick={() => setTagKey(null)}>
          <div className="duty-tag-preview-card" role="dialog" aria-modal="true" aria-labelledby="duty-tag-preview-title" onClick={event => event.stopPropagation()}>
            <div className="duty-tag-preview-head">
              <div>
                <h2 id="duty-tag-preview-title">{`${activeView.group ? `${activeView.group} 班组` : '长白班'} · ${activeView.side === 'night' ? '夜班' : '白班'}`}</h2>
                <p>{date} · {activeView.patrolEligible ? '点击姓名切换是否参与巡检' : '当前班组不参与自动巡检分配'}</p>
              </div>
              <button type="button" className="duty-tag-preview-close" aria-label="关闭人员标签" onClick={() => setTagKey(null)}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div
              className="duty-tag-preview-body"
              style={{
                '--duty-name-col': `${Math.max(39, ...activeView.previewPeople.map(person => [...person.name].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 255 ? 13 : 7.5), 0))) + 18}px`,
                '--duty-weight-col': `${Math.max(46, ...activeView.previewPeople.map(person => [...`权重 ${person.weight}`].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 255 ? 11 : ch === ' ' ? 3.5 : 6.5), 0) + 10))}px`,
              } as CSSProperties}
            >
              {activeView.previewPeople.map(person => {
                const tags = sortDutyTags(person.tags.filter(tag => tag.kind !== 'on'));
                const checked = activeView.selectedNames.includes(person.name);
                const toggleable = activeView.canTogglePatrol(person.name);
                return (
                  <div key={person.name} className="duty-tag-person">
                    {toggleable ? (
                      <button
                        type="button"
                        className="duty-tag-person-name duty-tag-person-name--toggle"
                        aria-pressed={checked}
                        title={checked ? `点击把 ${person.name} 移出巡检` : `点击把 ${person.name} 加入巡检`}
                        onClick={() => activeView.togglePatrol(person.name)}
                      >
                        {[...person.name].map((char, index) => (
                          <span key={index} className="duty-tag-person-char">{char}</span>
                        ))}
                      </button>
                    ) : (
                      <span className="duty-tag-person-name" title={person.name === activeView.leaderName ? '值班长不参与自动巡检分配' : '当前班组不参与自动巡检分配'}>
                        {[...person.name].map((char, index) => (
                          <span key={index} className="duty-tag-person-char">{char}</span>
                        ))}
                      </span>
                    )}
                    <span className="duty-tag-person-weight" title={`权重 ${person.weight}`}>权重 {person.weight}</span>
                    {tags.length > 0 && (
                      <span className="duty-tag-list">
                        {tags.map((tag, index) => <span key={`${tag.label}-${index}`} className={`duty-tag duty-tag--${tag.kind}`}>{tag.label}</span>)}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </details>
  );
}
