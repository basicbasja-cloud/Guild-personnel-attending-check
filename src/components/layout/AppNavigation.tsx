import { useState } from 'react';
import { GenesisMark } from '../ui/GenesisMark';

const icons = {
  attendance: 'M8 4H5v16h14V4h-3M8 3h8v4H8zM8 13l2 2 5-5',
  roster: 'M16 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m18 0v-2a4 4 0 0 0-3-4M13 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Zm3-3a3.5 3.5 0 0 1 0 7',
  management: 'M12 3l8 3v5c0 5-3.1 8-8 10-4.9-2-8-5-8-10V6l8-3Zm-4 9 3 3 5-5',
  league: 'M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3V6Zm6-3v15m6-12v15',
  announcements: 'M4 10v5h4l3 5m-3-5 11 4V6L8 10H4m4 0v5m14-5v5',
  calendar: 'M3 6h18v15H3zM3 10h18M7 3v5m10-5v5m-9 6h2m4 0h2m-8 4h2',
  kpi: 'M8 4h8v7a4 4 0 0 1-8 0V4Zm0 2H4v3a3 3 0 0 0 4 3m8-6h4v3a3 3 0 0 1-4 3m-4 3v5m-4 0h8',
  dashboard: 'M4 4v16h16M9 16v-4m5 4V8m5 8V5',
  'response-log': 'M12 7v5l3 2m6-2a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  admin: 'M6 10h12v11H6zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
};

export type AppTab = Exclude<keyof typeof icons, 'more'>;

export interface NavigationItem {
  id: AppTab;
  label: string;
  shortLabel?: string;
  count?: number;
  adminOnly?: boolean;
}

const primaryTabs: AppTab[] = ['attendance', 'management', 'roster', 'league'];

function TabIcon({ name }: { name: keyof typeof icons }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={name === 'more' ? 3 : 1.65} strokeLinecap="round" strokeLinejoin="round">
      <path d={icons[name]} />
    </svg>
  );
}

export function AppNavigation({ items, active, onNavigate }: {
  items: NavigationItem[];
  active: AppTab;
  onNavigate: (tab: AppTab) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const primary = primaryTabs.flatMap((id) => items.filter((item) => item.id === id));
  const secondary = items.filter((item) => !primaryTabs.includes(item.id));
  const secondaryCount = secondary.reduce((total, item) => total + (item.count ?? 0), 0);

  const tabButton = (item: NavigationItem, compact = false) => (
    <button
      key={item.id}
      type="button"
      aria-current={active === item.id ? 'page' : undefined}
      aria-label={compact ? item.label : undefined}
      className={compact ? 'mobile-nav-item' : 'workspace-nav-item'}
      onClick={() => { setExpanded(false); onNavigate(item.id); }}
    >
      <TabIcon name={item.id} />
      <span>{compact ? item.shortLabel ?? item.label : item.label}</span>
      {Boolean(item.count) && <span className="workspace-nav-count">{item.count}</span>}
    </button>
  );

  return (
    <>
      <nav aria-label="Guild navigation" className="workspace-nav">
        <div className="workspace-nav-brand">
          <GenesisMark size={34} />
          <div>
            <p className="genesis-wordmark">Genesis</p>
            <p className="workspace-nav-subtitle">Guild War Manager</p>
          </div>
        </div>
        <div className="workspace-nav-group">{primary.map((item) => tabButton(item))}</div>
        <div className="workspace-nav-group workspace-nav-group--secondary">{secondary.map((item) => tabButton(item))}</div>
      </nav>
      <nav aria-label="Guild navigation" className="mobile-nav" onKeyDown={(event) => {
        if (event.key === 'Escape') setExpanded(false);
      }}>
        {expanded && (
          <>
            <button type="button" className="mobile-nav-scrim" aria-label="Close navigation" onClick={() => setExpanded(false)} />
            <div className="mobile-nav-panel" id="guild-more-navigation">
              {secondary.map((item) => tabButton(item))}
            </div>
          </>
        )}
        <div className="mobile-nav-bar">
          {primary.map((item) => tabButton(item, true))}
          <button
            type="button"
            className="mobile-nav-item"
            aria-expanded={expanded}
            aria-controls={expanded ? 'guild-more-navigation' : undefined}
            aria-current={secondary.some((item) => item.id === active) ? 'true' : undefined}
            onClick={() => setExpanded((value) => !value)}
          >
            <TabIcon name="more" />
            <span>More</span>
            {secondaryCount > 0 && <span className="mobile-nav-unread"><span className="sr-only">{secondaryCount} unread</span></span>}
          </button>
        </div>
      </nav>
    </>
  );
}
