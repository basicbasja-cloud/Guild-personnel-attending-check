export function WeekControls({ label, isCurrent, onChange, disabled, className = '' }: {
  label: string;
  isCurrent: boolean;
  onChange: (delta: number) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={`workspace-week-controls workspace-panel flex items-center justify-between gap-2 p-2 ${className}`}>
      <button type="button" aria-label="Previous week" disabled={disabled} onClick={() => onChange(-1)} className="workspace-button">
        ‹
      </button>
      <div className="text-center">
        <p className="text-sm font-semibold text-white sm:text-base" aria-live="polite">{label}</p>
        {isCurrent && <span className="workspace-week-label">Current week</span>}
      </div>
      <button type="button" aria-label="Next week" disabled={disabled} onClick={() => onChange(1)} className="workspace-button">
        ›
      </button>
    </div>
  );
}
