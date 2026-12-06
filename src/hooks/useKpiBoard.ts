import { useState, useEffect, useCallback, useMemo } from 'react';
import { supabase } from '../lib/supabase';
import { withDbTiming } from '../lib/dbTiming';
import { shareRead } from '../lib/shareRead';
import { getUpcomingSaturday } from '../lib/week';
import { formatISO } from 'date-fns';
import { useDisabledUserIds } from './useAllProfiles';
import type { KpiBoardRow } from '../types';

// ── In-memory + localStorage cache ───────────────────────────────────────────
// Cache is keyed by week_start so different weeks are independent.
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 min — board refreshes after stats entry
const CACHE_PREFIX = 'gwm_kpi_board_v1_';

const memCache = new Map<string, { at: number; rows: KpiBoardRow[] }>();
const pendingReads = new Map<string, Promise<KpiBoardRow[]>>();

function readLocalCache(key: string): { at: number; rows: KpiBoardRow[] } | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.rows)) return null;
    return parsed as { at: number; rows: KpiBoardRow[] };
  } catch {
    return null;
  }
}

function writeLocalCache(key: string, rows: KpiBoardRow[]) {
  try {
    localStorage.setItem(key, JSON.stringify({ at: Date.now(), rows }));
  } catch {
    // Ignore quota errors.
  }
}

function cacheKey(weekStart: string) {
  return `${CACHE_PREFIX}${weekStart}`;
}

function fetchBoard(weekStart: string): Promise<KpiBoardRow[]> {
  const key = cacheKey(weekStart);
  const request: Promise<KpiBoardRow[]> = shareRead(pendingReads, key, async () => {
    const { data, error } = await withDbTiming('POST', 'kpi.public_board', (signal) =>
      supabase.rpc('get_kpi_public_board', { target_week_start: weekStart }).abortSignal(signal)
    );
    if (error) throw error;
    if (data !== null && !Array.isArray(data)) {
      throw new Error('KPI data could not be loaded. Please try again.');
    }
    const rows = (data as KpiBoardRow[] | null) ?? [];
    if (pendingReads.get(key) === request) {
      memCache.set(key, { at: Date.now(), rows });
      writeLocalCache(key, rows);
    }
    return rows;
  });
  return request;
}

/**
 * Preload the current week's KPI board into cache.
 * Start the request when opening the KPI tab.
 */
export async function preloadKpiBoard(): Promise<void> {
  const weekStart = formatISO(getUpcomingSaturday(new Date()), { representation: 'date' });
  const key = cacheKey(weekStart);
  const mem = memCache.get(key);
  if (mem && Date.now() - mem.at < CACHE_TTL_MS) return;
  const local = readLocalCache(key);
  if (local && Date.now() - local.at < CACHE_TTL_MS) {
    memCache.set(key, local);
    return;
  }
  await fetchBoard(weekStart).catch((err) => { console.error('[preloadKpiBoard]', err); });
}

/** Invalidate cache for a specific week (call after saving stats). */
export function invalidateKpiBoardCache(weekStart: string) {
  const key = cacheKey(weekStart);
  memCache.delete(key);
  pendingReads.delete(key);
  try { localStorage.removeItem(key); } catch { /* noop */ }
}

// ── Hook ──────────────────────────────────────────────────────────────────────



interface UseKpiBoardResult {
  rows: KpiBoardRow[];
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

export function useKpiBoard(weekStart: string): UseKpiBoardResult {
  const [rows, setRows]           = useState<KpiBoardRow[]>([]);
  const [loading, setLoading]     = useState(true);
  const [error, setError]         = useState<string | null>(null);
  const [tick, setTick]           = useState(0);

  const refresh = useCallback(() => {
    invalidateKpiBoardCache(weekStart);
    setTick((t) => t + 1);
  }, [weekStart]);

  useEffect(() => {
    let cancelled = false;
    const key = cacheKey(weekStart);

    // Serve from cache immediately while fetching in background
    const mem = memCache.get(key);
    if (mem) {
      setRows(mem.rows);
      setLoading(false);
      if (Date.now() - mem.at < CACHE_TTL_MS) return; // still fresh
    } else {
      const local = readLocalCache(key);
      if (local) {
        memCache.set(key, local);
        setRows(local.rows);
        setLoading(false);
        if (Date.now() - local.at < CACHE_TTL_MS) return; // still fresh
      }
    }

    // Fetch (stale-while-revalidate or first load)
    setLoading(true);
    setError(null);

    fetchBoard(weekStart)
      .then((fresh) => {
        if (cancelled) return;
        setRows(fresh);
        setLoading(false);
      })
      .catch((err: Error) => {
        if (cancelled) return;
        setError(err.message);
        setLoading(false);
      });

    return () => { cancelled = true; };
  }, [weekStart, tick]);

  // Disabled members stay viewable but are excluded from board calculations.
  const disabledUserIds = useDisabledUserIds();
  const filteredRows = useMemo(
    () => rows.filter((r) => !disabledUserIds.has(r.user_id)),
    [rows, disabledUserIds]
  );

  return { rows: filteredRows, loading, error, refresh };
}
