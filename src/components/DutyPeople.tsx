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
  const isNight = side === 'night';
  const zoneOf = (label: string) => dutyRules?.shifts[side]
    .find(tag => tag.name === label)?.zoneId;
  const tags = sortDutyTags(aggregatePatrolTags(
    person.tags.filter(tag => tag.kind !== 'on'), dutyRules?.zones ?? [], zoneOf,
  ));
  const primary = tags[0] || person.tags[0];
  const rest = isNight && primary.kind !== 'rest' ? tags.find(tag => tag.kind === 'rest') : undefined;
  const extra = Math.max(0, tags.length - 1 - (rest ? 1 : 0));
  const chipClass = primary.kind === 'leader' ? 'duty-person-chip--leader'
    : primary.kind === 'patrol' ? 'duty-person-chip--post'
    : primary.kind === 'cleaning' ? 'duty-person-chip--cleaning'
    : primary.kind === 'report' ? 'duty-person-chip--report'
    : primary.kind === 'rest' ? 'duty-person-chip--rest'
    : primary.kind === 'cross' || primary.kind === 'swap' ? 'duty-person-chip--cross'
    : '';
  // 多标签时底色按 2:1:1 分段（首标签占一半），用颜色块暗示还有其他标签
  const kinds = tags.map(tag => tag.kind).filter((kind, i, all) => all.indexOf(kind) === i).slice(0, 3);
  const chipBg = (kind: string) => `var(--duty-tag-${kind}-bg, transparent)`;
  const segmentStyle = kinds.length > 1
    ? { background: kinds.length === 2
        ? `linear-gradient(90deg, ${chipBg(kinds[0])} 0 66.7%, ${chipBg(kinds[1])} 66.7% 100%)`
        : `linear-gradient(90deg, ${chipBg(kinds[0])} 0 50%, ${chipBg(kinds[1])} 50% 75%, ${chipBg(kinds[2])} 75% 100%)` }
    : undefined;
  return (
    <span key={person.name} style={{ backdropFilter: 'none', WebkitBackdropFilter: 'none', ...segmentStyle }} className={`duty-person-chip ${chipClass}`}>
      <span className={primary.kind === 'rest' && isNight ? 'line-through' : ''}>{person.name}</span>
      {primary.kind !== 'on' && <span className="duty-person-role">{primary.label}</span>}
      {rest && <span className="duty-person-role duty-person-chip--rest">{rest.label}</span>}
      {extra > 0 && <span className="duty-person-chip-extra">+{extra}</span>}
    </span>
  );
}
