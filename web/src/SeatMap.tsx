import { useMemo } from 'react';
import type { Seat } from './seatState';

interface Props {
  seats: Seat[];
  focal: { x: number; y: number };
  mine: ReadonlySet<number>;
  selected: ReadonlySet<number>;
  onToggle: (seat: Seat) => void;
  disabled: boolean;
}

const R = 0.36;

export function SeatMap({ seats, focal, mine, selected, onToggle, disabled }: Props) {
  const { box, sections } = useMemo(() => {
    const xs = seats.map((s) => s.x).concat(focal.x);
    const ys = seats.map((s) => s.y).concat(focal.y - 1.5);
    const pad = 2;
    const minX = Math.min(...xs) - pad;
    const minY = Math.min(...ys) - pad;
    const box = `${minX} ${minY} ${Math.max(...xs) - minX + pad} ${Math.max(...ys) - minY + pad}`;
    const groups = new Map<string, Seat[]>();
    for (const s of seats) groups.set(s.section, [...(groups.get(s.section) ?? []), s]);
    const sections = [...groups].map(([code, list]) => ({
      code,
      x: list.reduce((a, s) => a + s.x, 0) / list.length,
      y: Math.min(...list.map((s) => s.y)) - 1.1,
    }));
    return { box, sections };
  }, [seats, focal]);

  if (!seats.length) return <p className="map-empty">Loading the seat map…</p>;

  return (
    <svg className="seat-map" viewBox={box} role="group" aria-label="Seat map. Stage at the top.">
      <path
        className="stage"
        d={`M ${focal.x - 9} ${focal.y - 0.4} Q ${focal.x} ${focal.y + 1.6} ${focal.x + 9} ${focal.y - 0.4} L ${focal.x + 9} ${focal.y - 1.6} L ${focal.x - 9} ${focal.y - 1.6} Z`}
      />
      <text className="stage-label" x={focal.x} y={focal.y - 0.55}>
        Stage
      </text>
      {sections.map((s) => (
        <text key={s.code} className="section-label" x={s.x} y={s.y}>
          {s.code}
        </text>
      ))}
      {seats.map((s) => {
        const state = mine.has(s.id) ? 'mine' : selected.has(s.id) ? 'selected' : s.status;
        const clickable = !disabled && (s.status === 'available' || selected.has(s.id));
        const label = `${s.section} row ${s.row} seat ${s.number}, ${state === 'held' ? 'held by someone else' : state}`;
        return (
          <circle
            key={s.id}
            cx={s.x}
            cy={s.y}
            r={R}
            className={`seat seat-${state}`}
            tabIndex={clickable ? 0 : -1}
            role="checkbox"
            aria-checked={selected.has(s.id)}
            aria-disabled={!clickable}
            aria-label={label}
            onClick={() => clickable && onToggle(s)}
            onKeyDown={(e) => {
              if (clickable && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                onToggle(s);
              }
            }}
          >
            <title>{label}</title>
          </circle>
        );
      })}
    </svg>
  );
}
