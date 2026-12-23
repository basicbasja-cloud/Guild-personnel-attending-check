/**
 * SyncEngine — central mutation queue + background tick + connection status.
 *
 * Training member moves are applied optimistically to UI state immediately, then
 * flushed to the database every TICK_MS milliseconds in a single batched
 * write. Coalescing by (setupId:userId) ensures only the final drag position
 * is written when a member is moved multiple times within one tick window.
 */
import { supabase } from './supabase';

export type SyncStatus = 'online' | 'syncing' | 'error' | 'offline';

export interface WarMutation {
  /** Coalesce key — last write wins per (setupId, userId) */
  key: string;
  setupId: string;
  userId: string;
  op: 'assign' | 'remove';
  partyId: string | null;
  position: number;
  isSubstitute: boolean;
}

type Listener<T> = (value: T) => void;

/** How often the queue is flushed to the database (milliseconds). */
const TICK_MS = 400;
const MAX_RETRY_DELAY_MS = 15_000;
const MAX_AUTOMATIC_RETRIES = 6;

class SyncEngineClass {
  private queue = new Map<string, WarMutation>();
  private _status: SyncStatus = 'online';
  private _isLive = false;
  private statusListeners = new Set<Listener<SyncStatus>>();
  private liveListeners = new Set<Listener<boolean>>();
  private pendingListeners = new Set<Listener<number>>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private flushInFlight = false;
  private retryAt = 0;
  private retryDelay = TICK_MS;
  private consecutiveFailures = 0;

  constructor() {
    this.startTick();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        this.retryPending();
        if (this._status === 'offline')
          this.setStatus(this.queue.size > 0 ? 'syncing' : 'online');
      });
      window.addEventListener('offline', () => this.setStatus('offline'));
    }
  }

  // ── Mutation queue ──────────────────────────────────────────────────────

  /** Enqueue a war member mutation. Same key = last write wins (coalesce). */
  enqueue(mut: WarMutation) {
    this.queue.set(mut.key, mut);
    if (this._status !== 'offline' && this._status !== 'error') this.setStatus('syncing');
    this.notifyPending();
    this.startTick(); // restart ticker if it was paused
  }

  getPendingCount() {
    return this.queue.size;
  }

  retryPending() {
    this.retryAt = 0;
    this.retryDelay = TICK_MS;
    this.consecutiveFailures = 0;
    if (this.queue.size > 0) {
      this.setStatus('syncing');
      this.startTick();
    }
  }

  hasPendingWrites() {
    return this.flushInFlight || this.queue.size > 0;
  }

  // ── Status ───────────────────────────────────────────────────────────────

  getStatus(): SyncStatus {
    return this._status;
  }

  getLive(): boolean {
    return this._isLive;
  }

  /** Called by useWarSetup realtime subscription handler. */
  setLive(live: boolean) {
    if (this._isLive === live) return;
    this._isLive = live;
    this.liveListeners.forEach((cb) => cb(live));
  }

  onStatus(cb: Listener<SyncStatus>): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  onLive(cb: Listener<boolean>): () => void {
    this.liveListeners.add(cb);
    return () => this.liveListeners.delete(cb);
  }

  onPending(cb: Listener<number>): () => void {
    this.pendingListeners.add(cb);
    return () => this.pendingListeners.delete(cb);
  }

  private setStatus(s: SyncStatus) {
    if (this._status === s) return;
    this._status = s;
    this.statusListeners.forEach((cb) => cb(s));
  }

  private notifyPending() {
    const count = this.queue.size;
    this.pendingListeners.forEach((cb) => cb(count));
  }

  // ── Tick loop ────────────────────────────────────────────────────────────

  private startTick() {
    if (this.tickTimer !== null) return;
    this.tickTimer = setInterval(() => void this.tick(), TICK_MS);
  }

  private stopTick() {
    if (this.tickTimer === null) return;
    clearInterval(this.tickTimer);
    this.tickTimer = null;
  }

  private async tick() {
    if (this.flushInFlight || Date.now() < this.retryAt || this.consecutiveFailures >= MAX_AUTOMATIC_RETRIES) return;
    if (this.queue.size === 0 || this._status === 'offline') {
      if (this.queue.size === 0) this.stopTick(); // pause when idle
      return;
    }

    // Snapshot and clear queue — new mutations during async work stay queued
    this.flushInFlight = true;
    const batch = [...this.queue.values()];
    const unfinished = new Set(batch);
    batch.forEach((m) => this.queue.delete(m.key));
    this.notifyPending();

    try {
      // Group by setupId so we batch all changes for one war in two queries
      const bySetup = new Map<string, WarMutation[]>();
      for (const m of batch) {
        const arr = bySetup.get(m.setupId) ?? [];
        arr.push(m);
        bySetup.set(m.setupId, arr);
      }

      for (const [setupId, mutations] of bySetup) {
        const removes = mutations.filter((m) => m.op === 'remove');
        const assigns = mutations.filter((m) => m.op === 'assign');

        // Deletes are only needed for explicit removals. Assignments use the
        // existing (war_setup_id, user_id) key so moves become one UPDATE or
        // INSERT instead of a delete followed by an insert.
        if (removes.length > 0) {
          const { error: delErr } = await supabase
            .from('war_party_members')
            .delete()
            .eq('war_setup_id', setupId)
            .in('user_id', removes.map((m) => m.userId));

          if (delErr) throw delErr;
          removes.forEach((mutation) => unfinished.delete(mutation));
        }

        if (assigns.length > 0) {
          const { error: upsertErr } = await supabase
            .from('war_party_members')
            .upsert(
              assigns.map((m) => ({
                war_setup_id: m.setupId,
                user_id: m.userId,
                party_id: m.partyId,
                position: m.position,
                is_substitute: m.isSubstitute,
              })),
              { onConflict: 'war_setup_id,user_id' }
            );

          if (upsertErr) throw upsertErr;
          assigns.forEach((mutation) => unfinished.delete(mutation));
        }
      }

      // If no new mutations arrived during the async work, go back to online
      if (this.queue.size === 0) this.stopTick(); // nothing left — pause ticker
      this.retryDelay = TICK_MS;
      this.retryAt = 0;
      this.consecutiveFailures = 0;
      if (this.getStatus() !== 'offline') this.setStatus(this.queue.size > 0 ? 'syncing' : 'online');
    } catch (err) {
      console.error('[SyncEngine] flush error:', err);
      // Re-queue failed mutations unless superseded by newer ones
      unfinished.forEach((m) => {
        if (!this.queue.has(m.key)) this.queue.set(m.key, m);
      });
      this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_DELAY_MS);
      this.retryAt = Date.now() + this.retryDelay;
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= MAX_AUTOMATIC_RETRIES) this.stopTick();
      if (this.getStatus() !== 'offline') this.setStatus('error');
    } finally {
      this.flushInFlight = false;
      this.notifyPending();
    }
  }
}

/** Singleton sync engine — import this everywhere you need it. */
export const syncEngine = new SyncEngineClass();

// ── Offline draft queue (persist across tab close) ──────────────────────────
// On page unload, snapshot any pending mutations to localStorage so they can
// be replayed on the next session open.
// Old drafts have no expected slot occupancy. Keep them on disk and require
// managers to re-enter War edits against the current board rather than replay.
const DRAFT_QUEUE_KEY = 'training_draft_queue_v2';

export function hasLegacyWarDraft(): boolean {
  try {
    return localStorage.getItem('war_draft_queue') !== null;
  } catch {
    return false;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    const pending = [...syncEngine['queue'].values()];
    if (pending.length === 0) {
      localStorage.removeItem(DRAFT_QUEUE_KEY);
      return;
    }
    try {
      localStorage.setItem(DRAFT_QUEUE_KEY, JSON.stringify(pending));
    } catch {
      // Ignore quota errors; losing the draft queue is acceptable.
    }
  });

  // Drain any queue persisted from a previous session as soon as the module loads.
  (async () => {
    try {
      const raw = localStorage.getItem(DRAFT_QUEUE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as WarMutation[];
      if (!Array.isArray(saved) || saved.length === 0) return;
      localStorage.removeItem(DRAFT_QUEUE_KEY);
      // Re-enqueue — the tick loop will flush them to DB.
      saved.forEach((m) => syncEngine.enqueue(m));
    } catch {
      localStorage.removeItem(DRAFT_QUEUE_KEY);
    }
  })();
}
