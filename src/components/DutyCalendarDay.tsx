import type { ButtonHTMLAttributes } from 'react';
import './DutyCalendarDay.css';

export function DutyCalendarDay({ cell, index: i, todayStr, selectedDate, groups, hasDuty, handlers }: {
  cell: { date: string; day: number; isToday: boolean }; index: number; todayStr: string; selectedDate: string | null;
  groups: string[]; hasDuty: boolean; handlers: ButtonHTMLAttributes<HTMLButtonElement>;
}) {
  const isSelected = selectedDate === cell.date;
  const isWeekend = i % 7 === 0 || i % 7 === 6;
  const dayOfMonth = cell.day;
  // 状态类由 .duty-day 系列样式接管(见 index.css"日历日格"分节):
  // 不走全局 .bg-white / .rounded-* —— 那些会被沉浸式主题统一改写成半透明白卡片。
  const dayStateClass = [
    hasDuty ? 'duty-day--has' : '',
    cell.date < todayStr ? 'duty-day--past' : cell.date > todayStr ? 'duty-day--future' : '',
    cell.isToday ? 'duty-day--today' : '',
    isWeekend ? 'duty-day--weekend' : '',
    isSelected ? 'duty-day--selected' : ''
  ].filter(Boolean).join(' ');

  return (
    <button type="button"
      data-date={cell.date || ''}
      aria-current={cell.isToday ? 'date' : undefined}
      aria-pressed={isSelected}
      aria-label={`${cell.date}${cell.isToday ? '，今天' : ''}${groups.length ? `，班组 ${groups.join('、')}` : '，无排班'}`}
      {...handlers}
      style={{ backdropFilter: 'none', WebkitBackdropFilter: 'none' }}
      className={`duty-day h-12 w-full touch-manipulation select-none ${dayStateClass}`}>
      <span className="duty-day-num">{dayOfMonth}</span>
      {hasDuty && (
        <span className="duty-day-badges" style={{
          gridTemplateColumns: `repeat(${Math.max(1, groups.length)}, minmax(0, 1fr))`,
          // 一张背景横向分色，相邻班组交界处留一段渐变过渡，避免硬切造成的错位与色差突兀。
          backgroundImage: groups.length ? `linear-gradient(to right, ${groups.map((g, index) => {
            const color = `var(--band-${['A', 'B', 'C', 'D'].includes(g) ? g : 'other'})`;
            const width = 100 / groups.length;
            // 每个交界处取段宽的 18%，最多 4%，至少 1.5%，保证窄色块也能看出过渡。
            const blend = Math.min(4, Math.max(1.5, width * 0.18));
            const start = index * width + (index === 0 ? 0 : blend / 2);
            const end = (index + 1) * width - (index === groups.length - 1 ? 0 : blend / 2);
            return `${color} ${start}%, ${color} ${end}%`;
          }).join(', ')})` : undefined,
        }}>
          {groups.map((g, index) => (
            <span key={`${g}-${index}`} className="duty-day-badge" data-group={g}>
              {g}
            </span>
          ))}
        </span>
      )}
    </button>
  );
}
