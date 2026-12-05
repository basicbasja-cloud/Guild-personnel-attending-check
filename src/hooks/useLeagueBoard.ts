import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import { shareRead } from '../lib/shareRead';
import { withDbTiming } from '../lib/dbTiming';

// ─── Meta cache (seasons + plans) ────────────────────────────────────────────
const META_CACHE_KEY    = 'gwm_league_meta_v1';
const META_NAVIGATION_CACHE_MS = 5_000;

interface MetaCache { at: number; seasons: LeagueSeason[]; plans: LeaguePlan[]; }
let metaMemCache: MetaCache | null = null;
const pendingMeta = new Map<'meta', Promise<MetaCache>>();

function readMetaLocal(): MetaCache | null {
  try { const r = localStorage.getItem(META_CACHE_KEY); return r ? JSON.parse(r) as MetaCache : null; } catch { return null; }
}
function writeMetaLocal(seasons: LeagueSeason[], plans: LeaguePlan[]) {
  try { localStorage.setItem(META_CACHE_KEY, JSON.stringify({ at: Date.now(), seasons, plans })); } catch { /**/ }
}

function saveLeagueMeta(seasons: LeagueSeason[], plans: LeaguePlan[]): MetaCache {
  metaMemCache = { at: Date.now(), seasons, plans };
  writeMetaLocal(seasons, plans);
  return metaMemCache;
}

function loadLeagueMeta(force = false): Promise<MetaCache> {
  if (!force && metaMemCache && Date.now() - metaMemCache.at < META_NAVIGATION_CACHE_MS) {
    return Promise.resolve(metaMemCache);
  }
  return shareRead(pendingMeta, 'meta', async () => {
    const [seasonsRes, plansRes] = await Promise.all([
      withDbTiming('GET', 'league_seasons.list', (signal) =>
        supabase.from('league_seasons').select('*').order('created_at', { ascending: false }).abortSignal(signal)
      ),
      withDbTiming('GET', 'league_plans.list', (signal) =>
        supabase.from('league_plans').select('*').order('sort_order').abortSignal(signal)
      ),
    ]);
    if (seasonsRes.error) throw seasonsRes.error;
    if (plansRes.error) throw plansRes.error;
    const seasons = (seasonsRes.data ?? []) as LeagueSeason[];
    const plans   = (plansRes.data   ?? []) as LeaguePlan[];
    return saveLeagueMeta(seasons, plans);
  });
}

/** Start loading league metadata alongside the tab module. */
export async function preloadLeagueBoard(): Promise<void> {
  await loadLeagueMeta().catch(() => {});
}

// ─── Domain types ────────────────────────────────────────────────────────────

export interface LeagueSeason {
  id: string;
  name: string;
  created_at: string;
}

export interface LeaguePlan {
  id: string;
  season_id: string;
  name: string;
  sort_order: number;
  created_at: string;
}

/** A party placed freely on the war map within a strategy plan */
export interface LeagueZoneAssignment {
  id: string;
  plan_id: string;
  zone_id: string | null;        // optional zone label (legacy)
  party_id: string | null;
  status: 'friendly' | 'enemy' | 'neutral';
  note: string | null;
  pos_x: number;                 // % of map width  (0–100)
  pos_y: number;                 // % of map height (0–100)
  updated_at: string;
}

/** A directed attack-wave arrow between two placed parties */
export interface LeagueArrow {
  id: string;
  plan_id: string;
  from_zone_id: string | null;   // legacy
  to_zone_id: string | null;     // legacy
  from_party_id: string | null;
  to_party_id: string | null;
  phase: 1 | 2 | 3;
  label: string | null;
  created_at: string;
}

/** A freehand-drawn stroke on the war map */
export interface LeagueDrawing {
  id: string;
  plan_id: string;
  phase: 1 | 2 | 3;
  points: { x: number; y: number }[];
  created_at: string;
}

// ─── Drawing limits ──────────────────────────────────────────────────────────

const MAX_DRAWING_POINTS = 500;
const REALTIME_RELOAD_DEBOUNCE_MS = 300;

/** Bound stored stroke size so long drawings cannot grow without limit. */
function capDrawingPoints(points: { x: number; y: number }[]): { x: number; y: number }[] {
  if (points.length <= MAX_DRAWING_POINTS) return points;
  const step = Math.ceil(points.length / MAX_DRAWING_POINTS);
  const capped = points.filter((_, index) => index % step === 0);
  const last = points[points.length - 1];
  if (capped[capped.length - 1] !== last) capped.push(last);
  return capped;
}

// ─── Hook state ──────────────────────────────────────────────────────────────

/** Minimal party info fetched from war_parties for plans that reference older weeks */
export interface HistoricParty {
  id: string;
  groupName: string;
  partyNumber: number;
  icon: string | null;
}

interface LeagueBoardState {
  seasons: LeagueSeason[];
  plans: LeaguePlan[];
  assignments: LeagueZoneAssignment[];
  arrows: LeagueArrow[];
  drawings: LeagueDrawing[];
  /** Party stubs fetched when a plan is loaded, keyed by party id */
  historicParties: HistoricParty[];
  activePlanId: string | null;
  loading: boolean;
  error: string | null;
}

interface LeagueBoardActions {
  setActivePlanId: (id: string | null) => void;
  createSeason: (name: string) => Promise<LeagueSeason>;
  createPlan: (seasonId: string, name: string) => Promise<LeaguePlan>;
  deleteItem: (kind: 'season' | 'plan', id: string) => Promise<void>;
  /** Place or move a party on the map */
  upsertAssignment: (
    planId: string,
    partyId: string,
    posX: number,
    posY: number,
    status?: LeagueZoneAssignment['status'],
    note?: string | null
  ) => Promise<void>;
  removeAssignment: (id: string) => Promise<void>;
  /** Move any assignment by its primary-key id (used for enemy markers) */
  moveAssignment: (id: string, posX: number, posY: number) => Promise<void>;
  /** Add a free-form enemy unit marker to the map */
  addEnemyMarker: (planId: string, posX: number, posY: number) => Promise<void>;
  /** Draw an attack arrow between two placed parties */
  upsertArrow: (
    planId: string,
    fromPartyId: string,
    toPartyId: string,
    phase: 1 | 2 | 3,
    label?: string | null
  ) => Promise<void>;
  deleteArrow: (id: string) => Promise<void>;
  /** Save a freehand-drawn stroke to the map */
  addDrawing: (planId: string, phase: 1 | 2 | 3, points: { x: number; y: number }[]) => Promise<void>;
  deleteDrawing: (id: string) => Promise<void>;
  reload: () => void;
}

export type UseLeagueBoardReturn = LeagueBoardState & LeagueBoardActions;

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useLeagueBoard(active = true): UseLeagueBoardReturn {
  const [state, setState] = useState<LeagueBoardState>(() => {
    // Seed from in-memory or localStorage cache for instant render
    const meta = metaMemCache ?? (() => { const l = readMetaLocal(); if (l) metaMemCache = l; return l; })();
    return {
      seasons:         meta?.seasons ?? [],
      plans:           meta?.plans   ?? [],
      assignments:     [],
      arrows:          [],
      drawings:        [],
      historicParties: [],
      activePlanId:    meta?.plans.find((plan) => plan.season_id === meta.seasons[0]?.id)?.id
                        ?? meta?.plans[0]?.id ?? null,
      loading:         !meta, // skip spinner if we have cached data
      error:           null,
    };
  });

  const loadData = useCallback(async (force = false) => {
    setState((s) => ({ ...s, loading: force || !metaMemCache, error: null }));
    try {
      const { seasons, plans } = await loadLeagueMeta(force);

      setState((s) => ({
        ...s,
        seasons,
        plans,
        loading: false,
        activePlanId: plans.some((plan) => plan.id === s.activePlanId)
          ? s.activePlanId
          : plans.find((plan) => plan.season_id === seasons[0]?.id)?.id ?? plans[0]?.id ?? null,
      }));
    } catch (err) {
      console.error('[useLeagueBoard] loadData:', err);
      setState((s) => ({ ...s, loading: false, error: (err as Error).message }));
    }
  }, []);

  const loadPlanData = useCallback(async (planId: string) => {
    try {
      const [assignRes, arrowRes, drawRes] = await Promise.all([
        supabase.from('league_zone_assignments')
          .select('*, party:war_parties(id,icon,party_number,group:war_groups!inner(name))')
          .eq('plan_id', planId),
        supabase.from('league_arrows').select('*').eq('plan_id', planId).order('phase'),
        supabase.from('league_drawings').select('*').eq('plan_id', planId).order('created_at'),
      ]);
      if (assignRes.error) throw assignRes.error;
      if (arrowRes.error) throw arrowRes.error;
      if (drawRes.error) throw drawRes.error;

      const parties = new Map<string, HistoricParty>();
      const assignments = ((assignRes.data ?? []) as unknown as (LeagueZoneAssignment & {
        party: { id: string; icon: string | null; party_number: number; group: { name: string } | null } | null;
      })[]).map(({ party, ...assignment }) => {
        if (party?.group) {
          parties.set(party.id, {
            id: party.id, icon: party.icon, partyNumber: party.party_number, groupName: party.group.name,
          });
        }
        return assignment;
      });

      setState((s) => s.activePlanId !== planId ? s : ({
        ...s,
        assignments,
        historicParties: [...parties.values()],
        arrows: (arrowRes.data ?? []) as LeagueArrow[],
        drawings: (drawRes.data ?? []).map((d) => ({
          ...d,
          points: capDrawingPoints((d.points ?? []) as { x: number; y: number }[]),
        })) as LeagueDrawing[],
      }));
    } catch (err) {
      console.error('[useLeagueBoard] loadPlanData:', err);
    }
  }, []);

  // Initial load — skipped while the tab is hidden so background tabs
  // don't burn Disk IO budget. Cache still renders instantly on open.
  useEffect(() => {
    if (!active) return;
    loadData();
  }, [loadData, active]);

  // Reload plan data when active plan changes
  useEffect(() => {
    if (!active) return;
    if (state.activePlanId) loadPlanData(state.activePlanId);
  }, [state.activePlanId, loadPlanData, active]);

  // Realtime subscriptions for the active plan
  useEffect(() => {
    if (!active) return;
    if (!state.activePlanId) return;
    const planId = state.activePlanId;

    // Coalesce bursts (e.g. a party swap or a few strokes) into one reload.
    let reloadTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReload = () => {
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        void loadPlanData(planId);
      }, REALTIME_RELOAD_DEBOUNCE_MS);
    };

    const channel = supabase
      .channel(`league_plan_${planId}`)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'league_zone_assignments',
        filter: `plan_id=eq.${planId}`,
      }, scheduleReload)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'league_arrows',
        filter: `plan_id=eq.${planId}`,
      }, scheduleReload)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'league_drawings',
        filter: `plan_id=eq.${planId}`,
      }, scheduleReload)
      .subscribe();

    return () => {
      if (reloadTimer) clearTimeout(reloadTimer);
      supabase.removeChannel(channel);
    };
  }, [state.activePlanId, loadPlanData, active]);

  // ── Actions ──────────────────────────────────────────────────────────

  const setActivePlanId = useCallback((id: string | null) => {
    setState((s) => s.activePlanId === id ? s : ({
      ...s, activePlanId: id, assignments: [], arrows: [], drawings: [], historicParties: [],
    }));
  }, []);

  const createSeason = useCallback(async (name: string): Promise<LeagueSeason> => {
    const { data, error } = await supabase.rpc('create_league_season_with_plan', { season_name: name });
    let season: LeagueSeason;
    let plan: LeaguePlan | null = null;
    if (error?.code === 'PGRST202') {
      // Preserve season creation on projects still using the original schema.
      const legacy = await supabase.from('league_seasons').insert({ name }).select().single();
      if (legacy.error) throw legacy.error;
      season = legacy.data as LeagueSeason;
    } else {
      if (error) throw error;
      ({ season, plan } = data as { season: LeagueSeason; plan: LeaguePlan });
    }
    if (metaMemCache) saveLeagueMeta([season, ...metaMemCache.seasons], plan ? [...metaMemCache.plans, plan] : metaMemCache.plans);
    setState((s) => ({
      ...s, seasons: [season, ...s.seasons], plans: plan ? [...s.plans, plan] : s.plans, activePlanId: plan?.id ?? null,
      assignments: [], arrows: [], drawings: [], historicParties: [],
    }));
    return season;
  }, []);

  const createPlan = useCallback(async (seasonId: string, name: string): Promise<LeaguePlan> => {
    const { data: last, error: readError } = await supabase
      .from('league_plans').select('sort_order').eq('season_id', seasonId)
      .order('sort_order', { ascending: false }).limit(1).maybeSingle();
    if (readError) throw readError;
    const nextOrder = ((last as { sort_order: number } | null)?.sort_order ?? -1) + 1;

    const { data, error } = await supabase
      .from('league_plans').insert({ season_id: seasonId, name, sort_order: nextOrder })
      .select().single();
    if (error) throw error;
    const plan = data as LeaguePlan;
    if (metaMemCache) saveLeagueMeta(metaMemCache.seasons, [...metaMemCache.plans, plan]);
    setState((s) => ({
      ...s, plans: [...s.plans, plan], activePlanId: plan.id,
      assignments: [], arrows: [], drawings: [], historicParties: [],
    }));
    return plan;
  }, []);

  const deleteItem = useCallback(async (kind: 'season' | 'plan', id: string): Promise<void> => {
    const { error } = await supabase.rpc('delete_league_item', { item_kind: kind, item_id: id });
    if (error) throw error;
    if (metaMemCache) {
      const { seasons, plans } = metaMemCache;
      saveLeagueMeta(
        kind === 'season' ? seasons.filter((season) => season.id !== id) : seasons,
        plans.filter((plan) => kind === 'season' ? plan.season_id !== id : plan.id !== id),
      );
    }
    setState((s) => {
      const seasons = kind === 'season' ? s.seasons.filter((season) => season.id !== id) : s.seasons;
      const plans = s.plans.filter((plan) => kind === 'season' ? plan.season_id !== id : plan.id !== id);
      if (plans.some((plan) => plan.id === s.activePlanId)) return { ...s, seasons, plans };

      const previousSeason = s.plans.find((plan) => plan.id === s.activePlanId)?.season_id;
      const nextPlan = plans.find((plan) => plan.season_id === previousSeason)
        ?? plans.find((plan) => plan.season_id === seasons[0]?.id)
        ?? plans[0];
      return {
        ...s, seasons, plans, activePlanId: nextPlan?.id ?? null,
        assignments: [], arrows: [], drawings: [], historicParties: [],
      };
    });
  }, []);

  const upsertAssignment = useCallback(async (
    planId: string,
    partyId: string,
    posX: number,
    posY: number,
    status: LeagueZoneAssignment['status'] = 'neutral',
    note: string | null = null
  ) => {
    const now = new Date().toISOString();
    const payload = { plan_id: planId, party_id: partyId, pos_x: posX, pos_y: posY, status, note, updated_at: now };

    // Optimistic update
    setState((s) => {
      const existing = s.assignments.find((a) => a.plan_id === planId && a.party_id === partyId);
      if (existing) {
        return {
          ...s,
          assignments: s.assignments.map((a) =>
            a.id === existing.id ? { ...a, pos_x: posX, pos_y: posY, status, note, updated_at: now } : a
          ),
        };
      }
      return {
        ...s,
        assignments: [
          ...s.assignments,
          { id: `tmp_${Date.now()}`, zone_id: null, ...payload } as LeagueZoneAssignment,
        ],
      };
    });

    const { error } = await supabase
      .from('league_zone_assignments')
      .upsert(payload, { onConflict: 'plan_id,party_id' });
    if (error) {
      console.error('[useLeagueBoard] upsertAssignment:', error);
      if (planId) loadPlanData(planId);
    }
  }, [loadPlanData]);

  const removeAssignment = useCallback(async (id: string) => {
    setState((s) => ({ ...s, assignments: s.assignments.filter((a) => a.id !== id) }));
    const { error } = await supabase.from('league_zone_assignments').delete().eq('id', id);
    if (error) console.error('[useLeagueBoard] removeAssignment:', error);
  }, []);

  const upsertArrow = useCallback(async (
    planId: string,
    fromPartyId: string,
    toPartyId: string,
    phase: 1 | 2 | 3,
    label: string | null = null
  ) => {
    const tempId = `tmp_${Date.now()}`;
    const optimistic: LeagueArrow = {
      id: tempId, plan_id: planId,
      from_zone_id: null, to_zone_id: null,
      from_party_id: fromPartyId, to_party_id: toPartyId,
      phase, label: label ?? null,
      created_at: new Date().toISOString(),
    };

    // Optimistic: show arrow immediately
    setState((s) => {
      const exists = s.arrows.find(
        (a) => a.plan_id === planId && a.from_party_id === fromPartyId && a.to_party_id === toPartyId && a.phase === phase
      );
      if (exists) return s;
      return { ...s, arrows: [...s.arrows, optimistic] };
    });

    const payload = { plan_id: planId, from_party_id: fromPartyId, to_party_id: toPartyId, phase, label };
    const { data, error } = await supabase
      .from('league_arrows')
      .upsert(payload, { onConflict: 'plan_id,from_party_id,to_party_id,phase' })
      .select().single();

    if (error) {
      console.error('[useLeagueBoard] upsertArrow:', error);
      // Revert optimistic
      setState((s) => ({ ...s, arrows: s.arrows.filter((a) => a.id !== tempId) }));
      return;
    }
    const arrow = data as LeagueArrow;
    setState((s) => ({
      ...s,
      arrows: s.arrows.map((a) => a.id === tempId ? arrow : a),
    }));
  }, []);

  const deleteArrow = useCallback(async (id: string) => {
    setState((s) => ({ ...s, arrows: s.arrows.filter((a) => a.id !== id) }));
    const { error } = await supabase.from('league_arrows').delete().eq('id', id);
    if (error) console.error('[useLeagueBoard] deleteArrow:', error);
  }, []);

  const moveAssignment = useCallback(async (id: string, posX: number, posY: number) => {
    const now = new Date().toISOString();
    setState((s) => ({
      ...s,
      assignments: s.assignments.map((a) =>
        a.id === id ? { ...a, pos_x: posX, pos_y: posY, updated_at: now } : a
      ),
    }));
    const { error } = await supabase
      .from('league_zone_assignments')
      .update({ pos_x: posX, pos_y: posY, updated_at: now })
      .eq('id', id);
    if (error) console.error('[useLeagueBoard] moveAssignment:', error);
  }, []);

  const addEnemyMarker = useCallback(async (planId: string, posX: number, posY: number) => {
    const zoneId = `enemy_${Date.now()}`;
    const now = new Date().toISOString();
    const tempId = `tmp_${Date.now()}`;
    const optimistic: LeagueZoneAssignment = {
      id: tempId, plan_id: planId, zone_id: zoneId, party_id: null,
      status: 'enemy', note: null, pos_x: posX, pos_y: posY, updated_at: now,
    };
    setState((s) => ({ ...s, assignments: [...s.assignments, optimistic] }));

    const { data, error } = await supabase
      .from('league_zone_assignments')
      .insert({ plan_id: planId, zone_id: zoneId, party_id: null,
                pos_x: posX, pos_y: posY, status: 'enemy', updated_at: now })
      .select().single();

    if (error) {
      console.error('[useLeagueBoard] addEnemyMarker:', error);
      setState((s) => ({ ...s, assignments: s.assignments.filter((a) => a.id !== tempId) }));
      return;
    }
    setState((s) => ({
      ...s,
      assignments: s.assignments.map((a) => a.id === tempId ? (data as LeagueZoneAssignment) : a),
    }));
  }, []);

  const reload = useCallback(() => {
    void loadData(true);
  }, [loadData]);

  const addDrawing = useCallback(async (
    planId: string,
    phase: 1 | 2 | 3,
    points: { x: number; y: number }[]
  ) => {
    const cappedPoints = capDrawingPoints(points);
    const tempId = `tmp_${Date.now()}`;
    const optimistic: LeagueDrawing = {
      id: tempId, plan_id: planId, phase, points: cappedPoints,
      created_at: new Date().toISOString(),
    };
    setState((s) => ({ ...s, drawings: [...s.drawings, optimistic] }));

    const { data, error } = await supabase
      .from('league_drawings')
      .insert({ plan_id: planId, phase, points: cappedPoints })
      .select().single();

    if (error) {
      console.error('[useLeagueBoard] addDrawing:', error);
      setState((s) => ({ ...s, drawings: s.drawings.filter((d) => d.id !== tempId) }));
      return;
    }
    const saved = data as { id: string; plan_id: string; phase: number; points: { x: number; y: number }[]; created_at: string };
    setState((s) => ({
      ...s,
      drawings: s.drawings.map((d) => d.id === tempId
        ? { ...saved, phase: saved.phase as 1 | 2 | 3 }
        : d),
    }));
  }, []);

  const deleteDrawing = useCallback(async (id: string) => {
    setState((s) => ({ ...s, drawings: s.drawings.filter((d) => d.id !== id) }));
    const { error } = await supabase.from('league_drawings').delete().eq('id', id);
    if (error) console.error('[useLeagueBoard] deleteDrawing:', error);
  }, []);

  return {
    ...state,
    setActivePlanId,
    createSeason,
    createPlan,
    deleteItem,
    upsertAssignment,
    removeAssignment,
    moveAssignment,
    addEnemyMarker,
    upsertArrow,
    deleteArrow,
    addDrawing,
    deleteDrawing,
    reload,
  };
}
