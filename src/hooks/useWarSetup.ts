import { useState, useEffect, useCallback } from 'react';
import { formatISO } from 'date-fns';
import { supabase } from '../lib/supabase';
import { withDbTiming } from '../lib/dbTiming';
import { getUpcomingSaturday } from '../lib/week';
import { syncEngine } from '../lib/syncEngine';
import type { WarSetup, WarGroup, WarParty, WarPartyMember, Profile, EventType } from '../types';
import { MAX_PARTIES_PER_GROUP } from '../types';

export interface WarSetupData {
  setup: WarSetup;
  groups: GroupWithParties[];
  substitutes: WarPartyMember[];
  /** True when the server is missing groups or party slots for this setup. */
  incomplete?: boolean;
}

export interface GroupWithParties {
  group: WarGroup;
  parties: PartyWithMembers[];
}

export interface PartyWithMembers {
  party: WarParty;
  members: WarPartyMember[];
}

// ── LocalStorage cache ──────────────────────────────────────────────────────
const CACHE_PREFIX = 'gwm_war_v1_';
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

// In-memory hot cache — avoids JSON.parse on every mount after first load
const hotCache = new Map<string, { at: number; data: WarSetupData }>();
const activeLoads = new Map<string, Promise<WarSetupData | null>>();

function cacheKey(weekStr: string, eventType: EventType, eventId?: string): string {
  if (eventType === 'training' && eventId) return `training_${eventId}`;
  return weekStr;
}

/**
 * A cached board is usable when the setup and its groups loaded. Boards with
 * groups but no party slots are the poisoned result of a previously failed
 * war_parties request, so they must never be served from cache.
 */
function isCacheUsable(data: WarSetupData): boolean {
  return Array.isArray(data.groups) &&
    data.groups.length > 0 &&
    data.groups.every((group) =>
      Array.isArray(group.parties) && group.parties.length > 0
    );
}

function readCache(weekStr: string, eventType: EventType = 'war', eventId?: string): { at: number; data: WarSetupData } | null {
  const key = cacheKey(weekStr, eventType, eventId);
  // Check RAM first
  const hot = hotCache.get(key);
  if (hot) {
    if (isCacheUsable(hot.data)) return hot;
    hotCache.delete(key);
  }
  // Fall back to localStorage
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // Guard against old cache format with missing/null arrays
    if (!parsed?.data || !Array.isArray(parsed.data.groups) || !Array.isArray(parsed.data.substitutes)) return null;
    const entry = parsed as { at: number; data: WarSetupData };
    if (!isCacheUsable(entry.data)) {
      localStorage.removeItem(CACHE_PREFIX + key);
      return null;
    }
    hotCache.set(key, entry); // promote to RAM
    return entry;
  } catch {
    return null;
  }
}

function writeCache(weekStr: string, data: WarSetupData, eventType: EventType = 'war', eventId?: string) {
  const key = cacheKey(weekStr, eventType, eventId);
  const entry = { at: Date.now(), data };
  hotCache.set(key, entry); // keep in RAM
  try {
    localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(entry));
  } catch {
    // Ignore quota errors.
  }
}

// ── Optimistic state helpers ────────────────────────────────────────────────

/** Remove a user from all slots/substitutes in a WarSetupData snapshot. */
function removeUserFromData(data: WarSetupData, userId: string): WarSetupData {
  return {
    ...data,
    groups: data.groups.map((g) => ({
      ...g,
      parties: g.parties.map((p) => ({
        ...p,
        members: p.members.filter((m) => m.user_id !== userId),
      })),
    })),
    substitutes: data.substitutes.filter((s) => s.user_id !== userId),
  };
}

/**
 * Place a user into a slot, displacing any existing occupant at that position.
 * Caller should pass the base data already stripped of the user's old slot.
 */
function placeUserInData(
  data: WarSetupData,
  userId: string,
  partyId: string | null,
  position: number,
  isSubstitute: boolean,
  profile: Profile
): WarSetupData {
  const base = removeUserFromData(data, userId);
  const newMember: WarPartyMember = {
    id: `opt-${userId}`,
    war_setup_id: data.setup.id,
    party_id: partyId,
    user_id: userId,
    position,
    is_substitute: isSubstitute,
    created_at: new Date().toISOString(),
    profile,
  };

  if (isSubstitute) {
    const substitutes = base.substitutes.filter((s) => s.position !== position);
    return { ...base, substitutes: [...substitutes, newMember] };
  }

  if (partyId) {
    const groups = base.groups.map((g) => ({
      ...g,
      parties: g.parties.map((p) => {
        if (p.party.id !== partyId) return p;
        const members = p.members.filter((m) => m.position !== position);
        return { ...p, members: [...members, newMember] };
      }),
    }));
    return { ...base, groups };
  }

  return base;
}

// ── Database loader ─────────────────────────────────────────────────────────

const WAR_READ_TIMEOUT_MS = 25_000;
const READ_RETRY_DELAY_MS = 500;
const REALTIME_BATCH_MS = 120;

/** Retry idempotent reads once so a transient network blip is not fatal. */
async function withReadRetry<T>(run: () => Promise<T>, attempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, READ_RETRY_DELAY_MS));
      }
    }
  }
  throw lastError;
}

async function loadSetupData(
  weekStartStr: string,
  eventType: EventType = 'war',
  eventId?: string
): Promise<WarSetupData | null> {
  const { data: setupData } = await withReadRetry(async () => {
    const result = await withDbTiming(
      'GET',
      eventType === 'training' ? `war_setups.byEvent event=${eventId}` : `war_setups.byWeek week=${weekStartStr}`,
      (signal) => {
        let query = supabase.from('war_setups').select('*');
        if (eventType === 'training' && eventId) {
          query = query.eq('event_id', eventId).eq('type', 'training');
        } else {
          query = query.eq('week_start', weekStartStr).eq('type', 'war');
        }
        return query.abortSignal(signal).maybeSingle();
      },
      WAR_READ_TIMEOUT_MS
    );
    if (result.error) throw new Error(`Failed to load war setup: ${result.error.message}`);
    return result;
  });

  if (!setupData) return null;
  const setup = setupData as WarSetup;

  // Load slot definitions with their groups while member assignments load separately.
  const [groupsResult, membersResult] = await Promise.all([
    withReadRetry(async () => {
      const result = await withDbTiming(
        'GET',
        `war_groups.bySetup setup=${setup.id}`,
        (signal) =>
          supabase
            .from('war_groups')
            .select('*, war_parties(*)')
            .eq('war_setup_id', setup.id)
            .order('group_number')
            .order('party_number', { referencedTable: 'war_parties' })
            .abortSignal(signal),
        WAR_READ_TIMEOUT_MS
      );
      if (result.error) throw new Error(`Failed to load war groups: ${result.error.message}`);
      return result;
    }),
    withReadRetry(async () => {
      const result = await withDbTiming(
        'GET',
        `war_party_members.bySetup setup=${setup.id}`,
        (signal) =>
          supabase
            .from('war_party_members')
            .select('*, profile:profiles(*)')
            .eq('war_setup_id', setup.id)
            .order('position')
            .abortSignal(signal),
        WAR_READ_TIMEOUT_MS
      );
      if (result.error) throw new Error(`Failed to load party members: ${result.error.message}`);
      return result;
    }),
  ]);

  const groupRows = (groupsResult.data ?? []) as (WarGroup & { war_parties: WarParty[] })[];
  const groups = groupRows.map(({ id, war_setup_id, group_number, name, created_at }) => ({
    id, war_setup_id, group_number, name, created_at,
  }));
  const members = ((membersResult.data ?? []) as WarPartyMember[]).filter((m) => !!m.profile);

  let parties = groupRows.flatMap((group) => group.war_parties);
  if (groups.length > 0) {
    // Repair missing default slots. Management passes the RLS insert check, so
    // any manager opening this page fixes the setup for everyone; viewers get a
    // permission error and keep seeing the partial board.
    const existingSlots = new Map<string, Set<number>>();
    for (const party of parties) {
      const numbers = existingSlots.get(party.group_id) ?? new Set<number>();
      numbers.add(party.party_number);
      existingSlots.set(party.group_id, numbers);
    }
    const missingSlots = groups.flatMap((group) => {
      const numbers = existingSlots.get(group.id) ?? new Set<number>();
      return Array.from({ length: MAX_PARTIES_PER_GROUP }, (_, i) => i + 1)
        .filter((partyNumber) => !numbers.has(partyNumber))
        .map((partyNumber) => ({ group_id: group.id, party_number: partyNumber }));
    });

    if (missingSlots.length > 0) {
      const { error: repairErr } = await withDbTiming(
        'POST',
        `war_parties.repairMissing groups=${groups.length} missing=${missingSlots.length}`,
        () =>
          supabase
            .from('war_parties')
            .upsert(missingSlots, { onConflict: 'group_id,party_number', ignoreDuplicates: true })
      );
      if (!repairErr) {
        try {
          parties = await withReadRetry(async () => {
            const result = await withDbTiming(
              'GET',
              `war_parties.repaired groups=${groups.length}`,
              (signal) =>
                supabase
                  .from('war_parties')
                  .select('*')
                  .in('group_id', groups.map((group) => group.id))
                  .order('party_number')
                  .abortSignal(signal),
              WAR_READ_TIMEOUT_MS
            );
            if (result.error) throw new Error(`Failed to load repaired party slots: ${result.error.message}`);
            return (result.data ?? []) as WarParty[];
          });
        } catch {
          // Keep the pre-repair list; the next load retries the refetch.
        }
      }
    }
  }
  const substitutes = members.filter((m) => m.is_substitute);

  const groupsWithParties: GroupWithParties[] = groups.map((group) => {
    const groupParties = parties.filter((p) => p.group_id === group.id);
    return {
      group,
      parties: groupParties.map((party) => ({
        party,
        members: members.filter((m) => m.party_id === party.id && !m.is_substitute),
      })),
    };
  });

  const incomplete =
    groupsWithParties.length === 0 ||
    groupsWithParties.some((group) => group.parties.length < MAX_PARTIES_PER_GROUP);

  // Never cache a partial layout: it would hide missing slots until the TTL
  // expires and could outlive a subsequent repair.
  const result: WarSetupData = { setup, groups: groupsWithParties, substitutes, incomplete };
  if (!incomplete) writeCache(weekStartStr, result, eventType, eventId);
  return result;
}

// AppContent, the management page, and the preload path can all request the
// same setup during login. Share that request instead of opening parallel DB
// round-trips for the same cache key.
async function loadSetupDataShared(
  weekStartStr: string,
  eventType: EventType = 'war',
  eventId?: string
): Promise<WarSetupData | null> {
  const key = cacheKey(weekStartStr, eventType, eventId);
  const existing = activeLoads.get(key);
  if (existing) return existing;

  const request = loadSetupData(weekStartStr, eventType, eventId);
  activeLoads.set(key, request);
  try {
    return await request;
  } finally {
    if (activeLoads.get(key) === request) activeLoads.delete(key);
  }
}

/**
 * Eagerly warm the war setup cache for the current week.
 * Start the request in parallel with loading the War Setup tab.
 */
export async function preloadWarSetup(weekStart?: Date): Promise<void> {
  const weekStartStr = formatISO(getUpcomingSaturday(weekStart ?? new Date()), { representation: 'date' });
  const cached = readCache(weekStartStr);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return;
  await loadSetupDataShared(weekStartStr).catch((err) => { console.error('[preloadWarSetup]', err); });
}

export function useWarSetup(
  weekStart?: Date,
  eventType?: EventType,
  eventId?: string,
  enabled = true
) {
  const currentWeekStart = getUpcomingSaturday(weekStart ?? new Date());
  const weekStartStr = formatISO(currentWeekStart, { representation: 'date' });
  const setupType: EventType = eventType ?? 'war';
  const isTraining = setupType === 'training';

  // Seed state from localStorage cache so UI is instantly populated
  const [storedData, setData] = useState<WarSetupData | null>(() => {
    const cached = readCache(weekStartStr, setupType, eventId);
    return cached?.data ?? null;
  });
  const matchesSelection = isTraining && eventId
    ? storedData?.setup.event_id === eventId
    : storedData?.setup.week_start === weekStartStr;
  const data = matchesSelection ? storedData : null;
  const [loading, setLoading] = useState(() => enabled && !data);
  const [error, setError] = useState<string | null>(null);

  const fetchSetup = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      const result = await loadSetupDataShared(weekStartStr, setupType, eventId);
      setData(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unknown error');
    } finally {
      setLoading(false);
    }
  }, [weekStartStr, setupType, eventId]);

  // Initial load: serve cache instantly, then refresh in background
  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    const cached = readCache(weekStartStr, setupType, eventId);
    if (cached?.data) {
      setData(cached.data);
      if (Date.now() - cached.at < CACHE_TTL_MS) {
        setLoading(false);
        return;
      }
    } else {
      setData(null);
      setLoading(true);
    }
    loadSetupDataShared(weekStartStr, setupType, eventId)
      .then((result) => { if (!cancelled) { setData(result); setLoading(false); } })
      .catch((e) => {
        if (!cancelled) {
          // Keep stale cache visible; only surface the error when there is no
          // cached board to fall back on.
          setData((prev) => {
            if (!prev) setError(e instanceof Error ? e.message : 'Unknown error');
            return prev;
          });
          setLoading(false);
        }
      });
    return () => { cancelled = true; };
  }, [enabled, weekStartStr, setupType, eventId]);

  // Realtime subscription — watch war_party_members for this setup.
  useEffect(() => {
    if (!enabled || !data?.setup.id) return;
    const setupId = data.setup.id;
    let disposed = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshInFlight = false;
    let pendingRefresh = false;

    function scheduleRefresh() {
      if (disposed || !pendingRefresh || refreshInFlight || syncEngine.hasPendingWrites()) return;
      if (refreshTimer === undefined) {
        refreshTimer = setTimeout(() => {
          refreshTimer = undefined;
          if (!disposed && !syncEngine.hasPendingWrites()) void handleChange();
        }, REALTIME_BATCH_MS);
      }
    }

    async function handleChange() {
      refreshInFlight = true;
      pendingRefresh = false;
      try {
        const result = await loadSetupDataShared(weekStartStr, setupType, eventId);
        if (syncEngine.hasPendingWrites()) pendingRefresh = true;
        else if (!disposed) setData(result);
      } catch (e) {
        // Keep the current board; a later event or manual refresh retries.
        console.error('[useWarSetup] realtime refresh failed:', e);
      } finally {
        refreshInFlight = false;
        scheduleRefresh();
      }
    }

    const unsubscribePending = syncEngine.onPending(scheduleRefresh);
    const channel = supabase
      .channel(`war-${setupId}-${Date.now()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'war_party_members', filter: `war_setup_id=eq.${setupId}` }, () => {
        pendingRefresh = true;
        scheduleRefresh();
      })
      .subscribe((status) => { if (!disposed) syncEngine.setLive(status === 'SUBSCRIBED'); });

    return () => {
      disposed = true;
      clearTimeout(refreshTimer);
      unsubscribePending();
      syncEngine.setLive(false);
      channel.unsubscribe().finally(() => supabase.removeChannel(channel));
    };
  }, [enabled, data?.setup.id, weekStartStr, setupType, eventId]);

  const createDefaultGroups = async (setupId: string) => {
    const FIXED_GROUPS = [
      { group_number: 1, name: 'Group A' },
      { group_number: 2, name: 'Group B' },
    ];
    for (const g of FIXED_GROUPS) {
      const { data: groupData } = await supabase
        .from('war_groups')
        .insert({ war_setup_id: setupId, group_number: g.group_number, name: g.name })
        .select('id')
        .single();
      if (groupData) {
        const partyRows = Array.from({ length: MAX_PARTIES_PER_GROUP }, (_, i) => ({
          group_id: (groupData as { id: string }).id,
          party_number: i + 1,
        }));
        await supabase.from('war_parties').insert(partyRows);
      }
    }
  };

  const createSetup = async (createdBy: string) => {
    if (isTraining && eventId) {
      const { data: existing } = await withDbTiming(
        'GET',
        `war_setups.exists event=${eventId}`,
        () =>
          supabase
            .from('war_setups')
            .select('id')
            .eq('event_id', eventId)
            .eq('type', 'training')
            .maybeSingle()
      );
      if (existing) { await fetchSetup(); return; }

      const { data: setup, error: err } = await withDbTiming(
        'POST',
        `war_setups.createTraining event=${eventId}`,
        () =>
          supabase
            .from('war_setups')
            .insert({
              week_start: weekStartStr,
              type: 'training',
              event_id: eventId,
              created_by: createdBy,
            })
            .select()
            .single()
      );

      if (err) { setError(err.message); return; }
      const setupId = (setup as WarSetup).id;
      await createDefaultGroups(setupId);
      await fetchSetup();
      return setup as WarSetup;
    }

    const { data: existing } = await withDbTiming(
      'GET',
      `war_setups.exists week=${weekStartStr}`,
      () =>
        supabase
          .from('war_setups')
          .select('id')
          .eq('week_start', weekStartStr)
          .eq('type', 'war')
          .maybeSingle()
    );

    if (existing) { await fetchSetup(); return; }

    const { data: setup, error: err } = await withDbTiming(
      'POST',
      `war_setups.create week=${weekStartStr}`,
      () =>
        supabase
          .from('war_setups')
          .insert({ week_start: weekStartStr, type: 'war', created_by: createdBy })
          .select()
          .single()
    );

    if (err) { setError(err.message); return; }

    const setupId = (setup as WarSetup).id;
    await createDefaultGroups(setupId);
    await fetchSetup();
    return setup as WarSetup;
  };

  const addGroup = async (setupId: string, groupNumber: number, name: string) => {
    const { error: err } = await withDbTiming(
      'POST',
      `war_groups.add setup=${setupId} group=${groupNumber}`,
      () => supabase.from('war_groups').insert({ war_setup_id: setupId, group_number: groupNumber, name })
    );
    const isDuplicateGroup = err?.code === '23505';
    if (err && !isDuplicateGroup) { setError(err.message); return; }

    const { data: newGroup } = await withDbTiming(
      'GET',
      `war_groups.find setup=${setupId} group=${groupNumber}`,
      () =>
        supabase
          .from('war_groups')
          .select('id')
          .eq('war_setup_id', setupId)
          .eq('group_number', groupNumber)
          .single()
    );

    if (newGroup) {
      const rows = Array.from({ length: MAX_PARTIES_PER_GROUP }, (_, index) => ({
        group_id: (newGroup as { id: string }).id,
        party_number: index + 1,
      }));

      await withDbTiming(
        'POST',
        `war_parties.ensureDefault group=${(newGroup as { id: string }).id}`,
        () =>
          supabase
            .from('war_parties')
            .upsert(rows, { onConflict: 'group_id,party_number', ignoreDuplicates: true })
      );
    }
    await fetchSetup();
  };

  const deleteGroup = async (groupId: string) => {
    // Defensive guard: a war setup must always keep at least 2 groups.
    // The UI hides the Delete button at 2 groups, but this protects
    // against direct calls / race conditions.
    if (data && data.groups.length <= 2) {
      setError('A war setup must keep at least 2 groups.');
      return;
    }

    const { error: err } = await withDbTiming(
      'DELETE',
      `war_groups.delete group=${groupId}`,
      () => supabase.from('war_groups').delete().eq('id', groupId)
    );

    if (err) {
      setError(err.message);
      return;
    }

    await fetchSetup();
  };

  /**
   * Assign a member to a party slot or substitute list.
   * Applies an optimistic UI update immediately, then queues a background DB
   * write through the syncEngine (flushed every ~400 ms).
   */
  const assignMember = async (
    setupId: string,
    userId: string,
    partyId: string | null,
    position: number,
    isSubstitute: boolean,
    profile?: Profile
  ) => {
    if (profile) {
      setData((prev) =>
        prev ? placeUserInData(prev, userId, partyId, position, isSubstitute, profile) : prev
      );
    }
    syncEngine.enqueue({
      key: `${setupId}:${userId}`,
      setupId, userId, op: 'assign', partyId, position, isSubstitute,
    });
  };

  /** Remove a member from all slots. Optimistic: vanishes from UI instantly. */
  const removeMember = async (setupId: string, userId: string) => {
    setData((prev) => (prev ? removeUserFromData(prev, userId) : prev));
    syncEngine.enqueue({
      key: `${setupId}:${userId}`,
      setupId, userId, op: 'remove', partyId: null, position: 0, isSubstitute: false,
    });
  };

  /**
   * Swap two members' positions. Optimistic: both positions update instantly.
   * Pass profiles so the UI reflects the new occupants without waiting for DB.
   */
  const swapMembers = async (
    setupId: string,
    userId1: string,
    userId2: string,
    partyId1: string | null,
    position1: number,
    isSubstitute1: boolean,
    partyId2: string | null,
    position2: number,
    isSubstitute2: boolean,
    profile1?: Profile,
    profile2?: Profile
  ) => {
    if (profile1 && profile2) {
      setData((prev) => {
        if (!prev) return prev;
        let next = removeUserFromData(prev, userId1);
        next = removeUserFromData(next, userId2);
        next = placeUserInData(next, userId1, partyId2, position2, isSubstitute2, profile1);
        next = placeUserInData(next, userId2, partyId1, position1, isSubstitute1, profile2);
        return next;
      });
    }
    syncEngine.enqueue({ key: `${setupId}:${userId1}`, setupId, userId: userId1, op: 'assign', partyId: partyId2, position: position2, isSubstitute: isSubstitute2 });
    syncEngine.enqueue({ key: `${setupId}:${userId2}`, setupId, userId: userId2, op: 'assign', partyId: partyId1, position: position1, isSubstitute: isSubstitute1 });
  };

  /**
   * Swap the entire member roster of two parties. Party numbers stay the same;
   * only the members (and their slot positions) are exchanged between parties.
   * Optimistic: both parties update instantly in UI, mutations queued to syncEngine.
   */
  const swapEntireParty = (setupId: string, partyAId: string, partyBId: string) => {
    if (!data) return;
    let partyAMembers: WarPartyMember[] = [];
    let partyBMembers: WarPartyMember[] = [];
    for (const g of data.groups) {
      for (const p of g.parties) {
        if (p.party.id === partyAId) partyAMembers = [...p.members];
        if (p.party.id === partyBId) partyBMembers = [...p.members];
      }
    }
    // Optimistic: swap party_id on every member, positions unchanged
    setData((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        groups: prev.groups.map((g) => ({
          ...g,
          parties: g.parties.map((p) => {
            if (p.party.id === partyAId) {
              return { ...p, members: partyBMembers.map((m) => ({ ...m, party_id: partyAId })) };
            }
            if (p.party.id === partyBId) {
              return { ...p, members: partyAMembers.map((m) => ({ ...m, party_id: partyBId })) };
            }
            return p;
          }),
        })),
      };
    });
    // Enqueue: A's members → party B, B's members → party A (keep same position)
    for (const m of partyAMembers) {
      syncEngine.enqueue({ key: `${setupId}:${m.user_id}`, setupId, userId: m.user_id, op: 'assign', partyId: partyBId, position: m.position, isSubstitute: false });
    }
    for (const m of partyBMembers) {
      syncEngine.enqueue({ key: `${setupId}:${m.user_id}`, setupId, userId: m.user_id, op: 'assign', partyId: partyAId, position: m.position, isSubstitute: false });
    }
  };

  /** Update the icon field on a war_party row. Optimistic: updates local state instantly. */
  const updatePartyIcon = async (partyId: string, icon: string | null) => {
    let updatedData: WarSetupData | null = null;
    setData((prev) => {
      if (!prev) return prev;
      const next = {
        ...prev,
        groups: prev.groups.map((g) => ({
          ...g,
          parties: g.parties.map((p) =>
            p.party.id === partyId ? { ...p, party: { ...p.party, icon } } : p
          ),
        })),
      };
      updatedData = next;
      return next;
    });
    const { error: err } = await supabase
      .from('war_parties')
      .update({ icon })
      .eq('id', partyId);
    if (err) {
      console.error('[useWarSetup] updatePartyIcon:', err);
    } else if (updatedData && isCacheUsable(updatedData)) {
      writeCache(weekStartStr, updatedData, setupType, eventId);
    }
  };

  return {
    data,
    loading,
    error,
    weekStartStr,
    refresh: fetchSetup,
    createSetup,
    addGroup,
    deleteGroup,
    assignMember,
    removeMember,
    swapMembers,
    swapEntireParty,
    updatePartyIcon,
  };
}
