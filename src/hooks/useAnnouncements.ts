import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import { withDbTiming } from '../lib/dbTiming';
import { shareRead } from '../lib/shareRead';
import { notifyDiscord, DiscordColors } from '../lib/discordNotify';

// ── Types ───────────────────────────────────────────────────────────────────

export interface Announcement {
  id: string;
  title: string;
  content: string;
  created_by: string;
  pinned: boolean;
  created_at: string;
  updated_at: string;
  author_username?: string;
}

// ── Cache ───────────────────────────────────────────────────────────────────

const NAVIGATION_CACHE_MS = 5_000;
const CACHE_KEY = 'gwm_announcements';

let memCacheData: Announcement[] | null = null;
let memCacheAt = 0;
const pendingReads = new Map<'announcements', Promise<Announcement[]>>();

async function readAnnouncements(): Promise<Announcement[]> {
  const { data, error } = await withDbTiming('GET', 'announcements.list', (signal) =>
    supabase.from('announcements')
      .select('id,title,content,created_by,pinned,created_at,updated_at,profiles!created_by(username)')
      .order('pinned', { ascending: false })
      .order('created_at', { ascending: false })
      .abortSignal(signal)
  );
  if (error) throw error;
  const mapped = (data ?? []).map(({ profiles, ...row }) => ({
    ...row,
    author_username: (Array.isArray(profiles) ? profiles[0] : profiles)?.username ?? 'Unknown',
  })) as Announcement[];
  memCacheData = mapped;
  memCacheAt = Date.now();
  writeCache(mapped);
  return mapped;
}

function loadAnnouncements(): Promise<Announcement[]> {
  if (memCacheData && Date.now() - memCacheAt < NAVIGATION_CACHE_MS) {
    return Promise.resolve(memCacheData);
  }
  return shareRead(pendingReads, 'announcements', readAnnouncements);
}

export async function preloadAnnouncements(): Promise<void> {
  await loadAnnouncements().catch(() => {});
}

function readCache(): Announcement[] | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed as Announcement[];
  } catch { return null; }
}

function writeCache(data: Announcement[]) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch { /* quota */ }
}

// ── Hook ─────────────────────────────────────────────────────────────────────

interface UseAnnouncementsResult {
  announcements: Announcement[];
  loading: boolean;
  error: string | null;
  create: (title: string, content: string, pinned: boolean) => Promise<boolean>;
  update: (id: string, title: string, content: string, pinned: boolean) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
}

export function useAnnouncements(isManagement: boolean, userId?: string): UseAnnouncementsResult {
  const [announcements, setAnnouncements] = useState<Announcement[]>(() => memCacheData ?? readCache() ?? []);
  const [loading, setLoading] = useState(() => announcements.length === 0);
  const [error, setError] = useState<string | null>(null);

  const fetch = useCallback(async (initialLoad = false) => {
    try {
      setAnnouncements(await (initialLoad ? loadAnnouncements() : readAnnouncements()));
      setError(null);
      setLoading(false);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to load announcements');
      setLoading(false);
    }
  }, []);

  // ── Initial fetch ──────────────────────────────────────────────────────
  useEffect(() => {
    void fetch(true);
  }, [fetch]);

  // ── Realtime subscription ───────────────────────────────────────────────
  useEffect(() => {
    const channel = supabase
      .channel('announcements-realtime')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'announcements' },
        () => {
          // Refetch on any change
          fetch();
        },
      )
      .subscribe();

    return () => { supabase.removeChannel(channel); };
  }, [fetch]);

  // ── Create ──────────────────────────────────────────────────────────────
  const create = useCallback(async (
    title: string,
    content: string,
    pinned: boolean,
  ): Promise<boolean> => {
    if (!isManagement) return false;

    // Optimistic update
    const temp: Announcement = {
      id: `temp-${Date.now()}`,
      title,
      content,
      created_by: '',
      pinned,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      author_username: 'You',
    };
    setAnnouncements((prev) => [temp, ...prev]);

    try {
      const insertPayload: Record<string, unknown> = {
        title,
        content,
        pinned,
      };
      if (userId) insertPayload.created_by = userId;
      const { error: err } = await supabase.from('announcements').insert(insertPayload);
      if (err) throw err;

      // Fire-and-forget: mirror new announcements to the Discord channel
      notifyDiscord({
        title: `📢 ${title}`,
        description: content.slice(0, 4000),
        color: pinned ? DiscordColors.amber : DiscordColors.indigo,
        fields: pinned ? [{ name: '📌', value: 'Pinned announcement', inline: false }] : [],
      });

      await fetch(); // Refresh to get real IDs
      return true;
    } catch (e: unknown) {
      // Rollback
      setAnnouncements((prev) => prev.filter((a) => a.id !== temp.id));
      console.error('[Announcements] Create error:', e);
      setError(e instanceof Error ? e.message : 'Failed to create announcement');
      return false;
    }
  }, [isManagement, userId, fetch]);

  // ── Update ──────────────────────────────────────────────────────────────
  const update = useCallback(async (
    id: string,
    title: string,
    content: string,
    pinned: boolean,
  ): Promise<boolean> => {
    if (!isManagement) return false;

    // Optimistic update
    setAnnouncements((prev) =>
      prev.map((a) => (a.id === id ? { ...a, title, content, pinned } : a)),
    );

    try {
      const { error: err } = await supabase
        .from('announcements')
        .update({ title, content, pinned, updated_at: new Date().toISOString() })
        .eq('id', id);
      if (err) throw err;
      return true;
    } catch (e: unknown) {
      await fetch(); // Rollback by refetching
      setError(e instanceof Error ? e.message : 'Failed to update announcement');
      return false;
    }
  }, [isManagement, fetch]);

  // ── Delete ──────────────────────────────────────────────────────────────
  const remove = useCallback(async (id: string): Promise<boolean> => {
    if (!isManagement) return false;

    // Optimistic removal
    const prev = announcements;
    setAnnouncements((a) => a.filter((x) => x.id !== id));

    try {
      const { error: err } = await supabase
        .from('announcements')
        .delete()
        .eq('id', id);
      if (err) throw err;
      return true;
    } catch (e: unknown) {
      setAnnouncements(prev); // Rollback
      setError(e instanceof Error ? e.message : 'Failed to delete announcement');
      return false;
    }
  }, [isManagement, announcements]);

  return { announcements, loading, error, create, update, remove };
}
