import { aggregatePatrolTags, type DutyRules } from '../utils/dutyRules';
import { sortDutyTags, type DutyTagPerson } from '../utils/dutyTags';
import './DutyPeople.css';

export function DutyHeading({ group: g, isNight, shiftLabel }: { group: string; isNight: boolean; shiftLabel: string }) {
  return (
    <div className="duty-section-heading">
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <span className={`duty-detail-badge duty-detail-badge--${g || 'L'}`}>
        <span className="duty-detail-badge-letter">{g || '长'}</span>
      </span>
      <span className="duty-group-title">{g ? `${g} 班组` : '长白班'}</span>
      </div>
      <span className={`duty-shift-label ${isNight ? 'duty-shift-label--night' : 'duty-shift-label--day'}`}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          {isNight ? <path d="M20.6 13.1A8.6 8.6 0 0 1 10.9 3.4 8.7 8.7 0 1 0 20.6 13.1Z" /> : <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5" /></>}
        </svg>
        {shiftLabel}
      </span>
    </div>
  );
}

export function DutyPersonChip({ person, rules: dutyRules, side }: {
  person: DutyTagPerson; rules?: DutyRules; side: 'white' | 'night';
}) {
  const zoneOf = (label: string) => dutyRules?.shifts[side]
    .find(tag => tag.name === label)?.zoneId;
  const tags = sortDutyTags(aggregatePatrolTags(
    person.tags.filter(tag => tag.kind !== 'on'), dutyRules?.zones ?? [], zoneOf,
  ));
  const primary = tags[0] || person.tags[0];
  const chipClass = primary.kind === 'leader' ? 'duty-person-chip--leader'
    : primary.kind === 'patrol' ? 'duty-person-chip--post'
    : primary.kind === 'cleaning' ? 'duty-person-chip--cleaning'
    : primary.kind === 'report' ? 'duty-person-chip--report'
    : primary.kind === 'rest' ? 'duty-person-chip--rest'
    : primary.kind === 'swap' ? 'duty-person-chip--swap'
    : primary.kind === 'cross' ? 'duty-person-chip--cross'
    : '';
  // 标签已按类型排序，每个标签占等宽一份，相邻同类合成一个色段。
  const stops: string[] = [];
  for (let start = 0; start < tags.length;) {
    const kind = tags[start].kind;
    let end = start + 1;
    while (end < tags.length && tags[end].kind === kind) end++;
    stops.push(`var(--duty-tag-${kind}-bg) ${start * 100 / tags.length}% ${end * 100 / tags.length}%`);
    start = end;
  }
  const background = stops.length > 1 ? `linear-gradient(90deg, ${stops.join(', ')})` : undefined;
  return (
    <span key={person.name} className={`duty-person-chip ${chipClass}`} style={{ background }}>
      <span>{person.name}</span>
      {primary.kind !== 'on' && <span className="duty-person-role">{primary.label}</span>}
      {tags.length > 1 && <span className="duty-person-chip-extra"
        title={tags.slice(1).map(tag => tag.label).join('、')}>+{tags.length - 1}</span>}
    </span>
  );
}
