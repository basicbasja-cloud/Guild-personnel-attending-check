import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';

interface RawAttendanceRow {
  user_id: string;
  week_start: string;
  status: string;
}

interface WeeklyTrendChartProps {
  weeks: string[];
  rows: RawAttendanceRow[];
  onBarClick?: (weekStart: string) => void;
  startAtLatest?: boolean;
}

const MAX_BAR_HEIGHT = 100;
const MIN_WEEK_WIDTH = 41;

export function WeeklyTrendChart({ weeks, rows, onBarClick, startAtLatest = false }: WeeklyTrendChartProps) {
  const titleId = useId();
  const viewportRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ offset: 0, limit: 0 });

  const weeklyData = useMemo(() => {
    const byWeek = new Map<string, { join: number; maybe: number; not_join: number }>();
    for (const week of weeks) byWeek.set(week, { join: 0, maybe: 0, not_join: 0 });
    for (const { week_start, status } of rows) {
      const counts = byWeek.get(week_start);
      if (counts && (status === 'join' || status === 'maybe' || status === 'not_join')) counts[status]++;
    }
    return [...byWeek].reverse().map(([week, counts]) => {
      const { join, maybe, not_join: notJoin } = counts;
      return { week, join, maybe, notJoin, total: join + maybe + notJoin };
    });
  }, [weeks, rows]);

  const maxVal = weeklyData.reduce((max, week) => Math.max(max, week.total), 0);
  const hasData = maxVal > 0;

  function updateScroll(viewport: HTMLDivElement) {
    const limit = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
    const offset = Math.min(limit, Math.max(0, Math.round(viewport.scrollLeft)));
    setScroll((current) => current.limit === limit && current.offset === offset ? current : { offset, limit });
  }

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const track = trackRef.current;
    if (!viewport || !track) return;
    if (startAtLatest) viewport.scrollLeft = viewport.scrollWidth;
    const observer = new ResizeObserver(() => updateScroll(viewport));
    observer.observe(viewport);
    observer.observe(track);
    return () => observer.disconnect();
  }, [startAtLatest, weeklyData.length, hasData]);

  return (
    <div className="min-w-0 bg-slate-900 rounded-xl border border-slate-700 p-4">
      <h3 id={titleId} className="text-white font-semibold text-sm mb-4">Weekly Attendance Trend</h3>
      {!hasData ? (
        <p className="text-slate-500 text-sm py-8 text-center">No attendance data for the last {weeks.length} weeks.</p>
      ) : (
        <>
          <div
            ref={viewportRef}
            role="region"
            aria-labelledby={titleId}
            tabIndex={0}
            onScroll={(event) => updateScroll(event.currentTarget)}
            className="min-w-0 overflow-x-auto overscroll-x-contain"
          >
            <div
              ref={trackRef}
              className="flex items-end gap-1.5 px-1 pb-1"
              style={{ minWidth: `max(100%, ${weeklyData.length * MIN_WEEK_WIDTH}px)`, height: MAX_BAR_HEIGHT + 26 }}
            >
              {weeklyData.map(({ week, join, maybe, notJoin, total }) => {
                const detail = `${week}, ${join} join, ${maybe} maybe, ${notJoin} can't join`;
                return (
                  <button
                    type="button"
                    key={week}
                    disabled={!onBarClick}
                    onClick={() => onBarClick?.(week)}
                    title={detail}
                    aria-label={detail}
                    className="flex h-full min-w-0 flex-1 flex-col justify-end gap-1 rounded-sm text-center enabled:hover:opacity-80"
                  >
                    <span
                      className="flex w-full flex-col-reverse overflow-hidden rounded-t-sm bg-slate-700/50"
                      style={{ height: Math.max(2, (total / maxVal) * MAX_BAR_HEIGHT) }}
                    >
                      <span className="bg-red-600/70" style={{ flexGrow: notJoin }} />
                      <span className="bg-amber-600/70" style={{ flexGrow: maybe }} />
                      <span className="bg-emerald-600/70" style={{ flexGrow: join }} />
                    </span>
                    <span className="text-[11px] tabular-nums text-slate-400">{week.slice(5)}</span>
                  </button>
                );
              })}
            </div>
          </div>
          {scroll.limit > 0 && (
            <div className="mt-2 flex items-center gap-2 text-[11px] text-slate-400">
              <span aria-hidden="true">Oldest</span>
              <input
                type="range"
                aria-label="Scroll through weeks"
                className="min-w-0 flex-1 accent-[var(--workspace-accent)]"
                min={0}
                max={scroll.limit}
                value={scroll.offset}
                onChange={(event) => {
                  const viewport = viewportRef.current;
                  if (!viewport) return;
                  viewport.scrollLeft = Number(event.currentTarget.value);
                  updateScroll(viewport);
                }}
              />
              <span aria-hidden="true">Latest</span>
            </div>
          )}
        </>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-3 text-xs text-slate-400">
        <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-emerald-600/70" /> Join</span>
        <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-amber-600/70" /> Maybe</span>
        <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-red-600/70" /> Can't Join</span>
      </div>
    </div>
  );
}
