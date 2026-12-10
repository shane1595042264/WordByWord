import { v4 as uuid } from 'uuid'
import { db } from '../db/database'
import type { Book, Chapter, Section, VocabEntry } from '../db/models'
import { SettingsService, type SyncedSettings } from './settings-service'
import { capVocabContext } from './translation-context'
import { capBookField } from '../book-field-limits'

const SYNC_DEBOUNCE_MS = 30_000
/**
 * Hard ceiling on how long the OLDEST unpushed write may sit in the debounce.
 * SYNC_DEBOUNCE_MS alone is a resetting trailing debounce: a reader who scrolls
 * at least once every 30s re-arms it forever and the session never syncs
 * (KAN-298). The cap bounds staleness without penalising idle users.
 */
const SYNC_MAX_WAIT_MS = 120_000
/**
 * Retry delays after a failed sync: 30s, 60s, 120s, then every 5 min. A failed
 * push leaves its rows dirty in IndexedDB, so something must re-attempt it
 * without waiting for the next local write (KAN-402).
 */
const SYNC_RETRY_BASE_MS = SYNC_DEBOUNCE_MS
const SYNC_RETRY_MAX_MS = 300_000
const LAST_SYNCED_KEY = 'nibble_lastSyncedAt'
// Push cursor, separate from the pull watermark above: client-clock ms taken just
// before the last successful push read its dirty rows.
const LAST_PUSHED_KEY = 'nibble_lastPushedAt'
const SYNC_LOG_KEY = 'nibble_syncLog'
// Each /sync pull page carries up to 5000 chapters and 5000 sections; this many
// pages is far past any real library and only stops a server that never ends.
const MAX_PULL_PAGES = 100

/**
 * A row written from server data is already in sync, so it carries the server's
 * updatedAt (as vocab always did). Stamping it `Date.now()` made every downloaded
 * book/chapter/section look like a fresh local edit to the next push.
 */
function serverStamp(updatedAt: unknown, fallback: number): number {
  const ms = typeof updatedAt === 'string' ? Date.parse(updatedAt) : NaN
  return Number.isFinite(ms) ? ms : fallback
}
/**
 * Server progress is a 0-1 float; locally it's a 0-100 integer percent. A bare
 * `* 100` turns 0.57 into 56.99999999999999, which the chapter list prints raw.
 */
function percentFromServer(fraction: number): number {
  return Math.round(fraction * 100)
}
const PENDING_VOCAB_DELETES_KEY = 'nibble_pendingVocabDeletes'
const MAX_PENDING_VOCAB_DELETES = 200
// Book remoteIds whose backend DELETE has not landed yet (KAN-349).
const PENDING_BOOK_DELETES_KEY = 'nibble_pendingBookDeletes'
const MAX_PENDING_BOOK_DELETES = 200

export interface CloudStatus {
  bookCount: number
  chapterCount: number
  sectionCount: number
  vocabCount: number
  lastUpdated: string | null
  books: { id: string; customTitle: string | null; catalogId: string; updatedAt: string }[]
}

/**
 * What a sync() call actually did. sync() never rejects — background callers
 * fire and forget — so a caller that must tell the user the truth (Settings >
 * Cloud Sync) reads this instead of relying on a catch that can't run (KAN-342).
 */
export type SyncResult =
  | { status: 'complete' }
  | { status: 'partial'; reason: string }
  | { status: 'skipped'; reason: 'in-progress' | 'no-token' }
  | { status: 'failed'; reason: string }

export interface SyncConflict {
  localOnlyBooks: number
  cloudOnlyBooks: number
  cloudDeletedBooks: number
}

class PdfDownloadError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly transient: boolean,
  ) {
    super(message)
    this.name = 'PdfDownloadError'
  }
}

type ConflictResolver = (conflict: SyncConflict) => Promise<'cloud' | 'local' | 'auto'>

class SyncService {
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  /** Timestamp of the first dirty write since the last committed sync (KAN-298). */
  private firstDirtyAt: number | null = null
  /** Syncs that have failed in a row since the last push landed (KAN-402). */
  private consecutiveFailures = 0
  private isSyncing = false
  /** The running sync() call, set synchronously so it also covers the token fetch. */
  private inFlight: Promise<SyncResult> | null = null
  private token: string | null = null
  private tokenExp = 0
  private cleanupFns: (() => void)[] = []
  private conflictResolver: ConflictResolver | null = null
  private hasInitSynced = false
  private abortController: AbortController | null = null

  // ── Status events ──────────────────────────────────────────

  private emitStatus(
    status: 'syncing' | 'complete' | 'error',
    message: string,
    progress?: { current: number; total: number },
  ) {
    window.dispatchEvent(new CustomEvent('nibble:sync-status', {
      detail: { status, message, progress: progress ?? null },
    }))
  }

  // ── Lifecycle ────────────────────────────────────────────────

  /** Register a callback for when sync finds conflicts (used by UI) */
  onConflict(resolver: ConflictResolver) {
    this.conflictResolver = resolver
  }

  init() {
    const onBeforeUnload = () => this.flushSync()
    window.addEventListener('beforeunload', onBeforeUnload)
    this.cleanupFns.push(() => window.removeEventListener('beforeunload', onBeforeUnload))

    // flushSync() runs inside beforeunload and so must be synchronous — it cannot
    // await the IndexedDB reads needed to build the entity arrays, which is why it
    // only carries the settings blob. visibilitychange gives us an async window to
    // run the real sync() path, and it is the only reliable signal on mobile where
    // beforeunload frequently never fires at all (KAN-298).
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden') return
      // firstDirtyAt is cleared the moment a sync commits, so a tab-switch with
      // nothing pending costs no request.
      if (this.firstDirtyAt === null) return
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer)
        this.debounceTimer = null
      }
      this.log('sync:visibility', 'tab hidden with pending changes — flushing')
      void this.sync()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    this.cleanupFns.push(() => document.removeEventListener('visibilitychange', onVisibilityChange))

    // Back online after a failed push: retry now instead of sitting out the backoff.
    const onOnline = () => {
      if (this.firstDirtyAt === null || this.inFlight) return
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer)
        this.debounceTimer = null
      }
      this.log('sync:online', 'connection restored with pending changes — syncing')
      void this.sync()
    }
    window.addEventListener('online', onOnline)
    this.cleanupFns.push(() => window.removeEventListener('online', onOnline))

    // Full sync on init — always sync from epoch on first load to catch all changes
    this.hasInitSynced = false
    this.syncWithRetry()
  }

  /**
   * Attempt sync with retry — handles the race condition where
   * the session cookie may not be fully propagated yet after login.
   */
  private async syncWithRetry(retries = 3, delayMs = 1500): Promise<void> {
    for (let attempt = 1; attempt <= retries; attempt++) {
      const tokenBefore = await this.getToken()
      if (tokenBefore) {
        // Token available — sync will proceed normally
        await this.sync()
        return
      }
      this.log('init:retry', `token not available, attempt ${attempt}/${retries}`)
      if (attempt < retries) {
        await new Promise(r => setTimeout(r, delayMs))
      }
    }
    // Final attempt even without token pre-check — sync() handles null gracefully
    this.log('init:retry', 'all retries exhausted, attempting final sync')
    await this.sync()
  }

  destroy() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = null
    this.firstDirtyAt = null
    this.consecutiveFailures = 0
    // Abort any in-flight sync fetch to prevent stale responses from overwriting newer data
    if (this.abortController) {
      this.abortController.abort()
      this.abortController = null
    }
    this.cleanupFns.forEach(fn => fn())
    this.cleanupFns = []
    // Reset syncing flag so the next init() can sync successfully
    this.isSyncing = false
    this.inFlight = null
  }

  /**
   * Push what is still waiting on the debounce, and let an in-flight push
   * finish, before Sign Out wipes IndexedDB — destroy() would cancel both and
   * drop up to 30s of progress (KAN-368). Never rejects: resolves false when
   * the flush did not complete within timeoutMs, and the caller's destroy()
   * then aborts whatever is still running.
   */
  async flushPending(timeoutMs: number): Promise<boolean> {
    if (this.firstDirtyAt === null && !this.inFlight) return true
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.log('sync:signout-flush', 'pushing pending changes before sign-out')

    const flush = (async () => {
      let result: SyncResult | null = null
      while (this.inFlight) result = await this.inFlight
      // A write that landed mid-flight re-sets firstDirtyAt and missed that
      // payload; a failed push left its rows dirty. Either way, one more go.
      if (result === null || result.status !== 'complete' || this.firstDirtyAt !== null) {
        result = await this.syncAfterInFlight()
      }
      return result.status === 'complete'
    })().catch(() => false)

    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), timeoutMs)
    })
    try {
      const ok = await Promise.race([flush, timedOut])
      if (!ok) this.log('sync:signout-flush', 'pending changes were not pushed before sign-out')
      return ok
    } finally {
      clearTimeout(timer)
    }
  }

  // ── Logging ───────────────────────────────────────────────────

  private log(action: string, details?: string) {
    const entry = `[${new Date().toISOString()}] ${action}${details ? ': ' + details : ''}`
    console.log('[sync]', entry)
    try {
      const logs = JSON.parse(localStorage.getItem(SYNC_LOG_KEY) || '[]') as string[]
      logs.push(entry)
      // Keep last 100 entries
      if (logs.length > 100) logs.splice(0, logs.length - 100)
      localStorage.setItem(SYNC_LOG_KEY, JSON.stringify(logs))
    } catch { /* ignore */ }
  }

  getSyncLog(): string[] {
    try {
      return JSON.parse(localStorage.getItem(SYNC_LOG_KEY) || '[]')
    } catch { return [] }
  }

  // ── Pending vocab deletes ─────────────────────────────────────
  //
  // A vocab delete is the one mutation that cannot ride the normal dirty-window
  // push: once the local row is gone there is nothing left for sync() to send.
  // The backend delete is a SOFT delete, so a DELETE that never lands leaves the
  // server row ACTIVE and the next full download resurrects the word (KAN-283).
  // Failed deletes are therefore parked in localStorage and re-issued on every
  // sync tick until the backend settles them.

  private readIdQueue(key: string): string[] {
    try {
      const raw = JSON.parse(localStorage.getItem(key) || '[]')
      return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : []
    } catch {
      return []
    }
  }

  private writeIdQueue(key: string, ids: string[], max: number): void {
    try {
      if (ids.length === 0) {
        localStorage.removeItem(key)
        return
      }
      // Keep the newest ids if the queue ever runs away (sustained offline +
      // bulk deletes) so localStorage cannot grow without bound.
      localStorage.setItem(key, JSON.stringify(ids.slice(-max)))
    } catch { /* ignore */ }
  }

  private readPendingVocabDeletes(): string[] {
    return this.readIdQueue(PENDING_VOCAB_DELETES_KEY)
  }

  private writePendingVocabDeletes(ids: string[]): void {
    this.writeIdQueue(PENDING_VOCAB_DELETES_KEY, ids, MAX_PENDING_VOCAB_DELETES)
  }

  /** Vocab ids whose backend soft-delete has not landed yet. */
  getPendingVocabDeletes(): string[] {
    return this.readPendingVocabDeletes()
  }

  private queueVocabDelete(id: string): void {
    const ids = this.readPendingVocabDeletes()
    if (ids.includes(id)) return
    ids.push(id)
    this.writePendingVocabDeletes(ids)
    this.log('vocab:delete-queued', `${id} — backend delete failed, will retry next sync`)
  }

  private unqueueVocabDelete(id: string): void {
    const ids = this.readPendingVocabDeletes()
    const next = ids.filter(x => x !== id)
    if (next.length !== ids.length) this.writePendingVocabDeletes(next)
  }

  /**
   * Issue the backend soft-delete for one vocab id.
   * Returns true when the server state is settled — 2xx, or 404 meaning the row
   * is already gone (or belongs to another user, which the backend reports as
   * notFound). Returns false for anything retryable: 5xx, network, abort.
   */
  private async deleteVocabOnServer(id: string, token: string, signal?: AbortSignal): Promise<boolean> {
    return this.deleteOnServer(`vocabulary/${id}`, token, signal)
  }

  private async deleteOnServer(path: string, token: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await fetch(`${this.getApiUrl()}/${path}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
        signal,
      })
      if (res.ok || res.status === 404) return true
      // Stale JWT — drop the cached token so the next tick fetches a fresh one.
      if (res.status === 401) this.token = null
      return false
    } catch {
      return false
    }
  }

  /**
   * Soft-delete a vocab entry on the backend. Removing the local IndexedDB row
   * is the caller's job — this makes only the SERVER side durable: on any
   * failure the id is parked and retried on every later sync tick, so a delete
   * issued while offline or with an expired session still lands instead of
   * being silently reversed by the next download-from-cloud (KAN-283).
   */
  async deleteVocabRemote(id: string): Promise<boolean> {
    const token = await this.getToken()
    if (!token) {
      this.queueVocabDelete(id)
      return false
    }
    if (await this.deleteVocabOnServer(id, token)) {
      this.unqueueVocabDelete(id)
      return true
    }
    this.queueVocabDelete(id)
    return false
  }

  /**
   * Re-issue every parked vocab delete. Runs at the head of a sync tick so an
   * id that settles here is already tombstoned by the time the POST /sync pull
   * runs — otherwise the still-active server row gets re-added locally.
   */
  private async drainVocabDeletes(token: string, signal?: AbortSignal): Promise<void> {
    const pending = this.readPendingVocabDeletes()
    if (pending.length === 0) return
    const settledIds = new Set<string>()
    for (const id of pending) {
      if (await this.deleteVocabOnServer(id, token, signal)) settledIds.add(id)
    }
    // Re-read rather than writing a snapshot: a delete that failed while this
    // drain was awaiting the network must not be dropped from the queue.
    const remaining = this.readPendingVocabDeletes().filter(id => !settledIds.has(id))
    this.writePendingVocabDeletes(remaining)
    const settled = settledIds.size
    this.log(
      'vocab:delete-drain',
      `${settled}/${pending.length} pending delete${pending.length === 1 ? '' : 's'} settled${remaining.length ? `, ${remaining.length} still queued` : ''}`,
    )
  }

  // ── Pending book deletes ─────────────────────────────────────
  //
  // Same shape as the vocab queue above. BookRepository.delete() removes the
  // local rows first, so a DELETE /books/:id that fails leaves the server book
  // ACTIVE and the next init sync re-downloads it as cloud-only (KAN-349).
  // Failed deletes are parked by remoteId and re-issued every sync tick; until
  // they land, the pending ids are held out of every download path.

  private readPendingBookDeletes(): string[] {
    return this.readIdQueue(PENDING_BOOK_DELETES_KEY)
  }

  private writePendingBookDeletes(ids: string[]): void {
    this.writeIdQueue(PENDING_BOOK_DELETES_KEY, ids, MAX_PENDING_BOOK_DELETES)
  }

  /** Book remoteIds whose backend soft-delete has not landed yet. */
  getPendingBookDeletes(): string[] {
    return this.readPendingBookDeletes()
  }

  private queueBookDelete(remoteId: string): void {
    const ids = this.readPendingBookDeletes()
    if (ids.includes(remoteId)) return
    ids.push(remoteId)
    this.writePendingBookDeletes(ids)
    this.log('book:delete-queued', `${remoteId} — backend delete failed, will retry next sync`)
  }

  private unqueueBookDelete(remoteId: string): void {
    const ids = this.readPendingBookDeletes()
    const next = ids.filter(x => x !== remoteId)
    if (next.length !== ids.length) this.writePendingBookDeletes(next)
  }

  /**
   * Soft-delete a book on the backend by its remoteId. Removing the local rows
   * is the caller's job; on any failure the id is parked and retried on every
   * later sync tick. Returns true once the server state is settled (2xx/404).
   */
  async deleteBookRemote(remoteId: string): Promise<boolean> {
    const token = await this.getToken()
    if (token && (await this.deleteOnServer(`books/${remoteId}`, token))) {
      this.unqueueBookDelete(remoteId)
      return true
    }
    this.queueBookDelete(remoteId)
    return false
  }

  /**
   * Re-issue every parked book delete. Runs at the head of a sync tick so a
   * delete that settles here comes back tombstoned in the same pull.
   */
  private async drainBookDeletes(token: string, signal?: AbortSignal): Promise<void> {
    const pending = this.readPendingBookDeletes()
    if (pending.length === 0) return
    const settledIds = new Set<string>()
    for (const id of pending) {
      if (await this.deleteOnServer(`books/${id}`, token, signal)) settledIds.add(id)
    }
    // Re-read rather than writing a snapshot: a delete that failed while this
    // drain was awaiting the network must not be dropped from the queue.
    const remaining = this.readPendingBookDeletes().filter(id => !settledIds.has(id))
    this.writePendingBookDeletes(remaining)
    const settled = settledIds.size
    this.log(
      'book:delete-drain',
      `${settled}/${pending.length} pending delete${pending.length === 1 ? '' : 's'} settled${remaining.length ? `, ${remaining.length} still queued` : ''}`,
    )
  }

  // ── Dirty trigger ────────────────────────────────────────────

  markDirty() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    const now = Date.now()
    if (this.firstDirtyAt === null) this.firstDirtyAt = now
    const elapsed = now - this.firstDirtyAt

    // Past the cap: push now rather than re-arming. Skipped while a sync is in
    // flight — sync() early-returns on 'already syncing', which would drop this
    // entity with no timer left to retry it (the KAN-245 failure mode); we fall
    // through and arm the normal debounce as the safety net instead.
    if (elapsed >= SYNC_MAX_WAIT_MS && !this.isSyncing && !this.inFlight) {
      // Restart the window even though sync() may early-return (e.g. no token),
      // so a sync that never commits can't be re-attempted on every write.
      this.firstDirtyAt = now
      this.debounceTimer = null
      void this.sync()
      return
    }

    // Clamp the delay to the remaining budget so repeated calls converge on
    // firstDirtyAt + SYNC_MAX_WAIT_MS instead of overshooting it.
    const remaining = SYNC_MAX_WAIT_MS - elapsed
    const delay = remaining > 0 ? Math.min(SYNC_DEBOUNCE_MS, remaining) : SYNC_DEBOUNCE_MS
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.sync()
    }, delay)
  }

  /**
   * Trigger a sync immediately, bypassing the debounce. Use for deliberate
   * user actions (e.g. adding a vocab word) where waiting 30s feels broken.
   *
   * If a sync is already in flight, an immediate sync() would early-return
   * (see sync(): 'already syncing') and silently drop this entity — with no
   * timer left armed to retry it. In that case we fall back to the regular
   * debounce via markDirty() so the entity is guaranteed to be picked up once
   * the current sync ends. This makes syncNow() self-rescheduling: callers no
   * longer have to arm the safety net themselves.
   */
  syncNow(): void {
    if (this.isSyncing || this.inFlight) {
      // A sync is already running — an immediate sync() would no-op. Arm the
      // debounce so this entity still gets pushed after the current sync ends.
      this.markDirty()
      return
    }
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    void this.sync()
  }

  // ── Token management ─────────────────────────────────────────

  private async getToken(): Promise<string | null> {
    if (this.token && Date.now() < this.tokenExp - 60_000) {
      return this.token
    }
    try {
      const res = await fetch('/api/auth/token')
      if (!res.ok) return null
      const { token } = await res.json()
      this.token = token
      try {
        const payload = JSON.parse(atob(token.split('.')[1]))
        this.tokenExp = payload.exp * 1000
      } catch {
        this.tokenExp = Date.now() + 23 * 60 * 60 * 1000
      }
      return this.token
    } catch {
      return null
    }
  }

  private getApiUrl(): string {
    return process.env.NEXT_PUBLIC_API_URL || ''
  }

  /**
   * /sync sends chapters and sections one page at a time; a non-null pullCursor
   * means more remain. Fetch the rest (same lastSyncedAt, empty push) and append
   * them to the first page, so everything downstream sees the whole pull. The
   * first page's syncedAt stays the watermark: a row edited mid-paging is newer
   * than it and comes back next sync. Throws rather than return a partial pull,
   * so the caller never advances LAST_SYNCED_KEY past unsent rows (KAN-397).
   */
  private async fetchRemainingPullPages(
    result: { serverChanges: { chapters?: unknown[]; sections?: unknown[] }; pullCursor?: unknown },
    lastSyncedAt: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<void> {
    let cursor = result.pullCursor
    for (let page = 2; cursor; page++) {
      if (page > MAX_PULL_PAGES) throw new Error(`Sync pull did not finish after ${MAX_PULL_PAGES} pages`)
      this.emitStatus('syncing', `:pull page ${page}`)
      const res = await fetch(`${this.getApiUrl()}/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          lastSyncedAt,
          changes: { books: [], chapters: [], sections: [], vocabulary: [], settings: null, exerciseProgress: [] },
          pullCursor: cursor,
        }),
        signal,
      })
      if (!res.ok) throw new Error(`Sync pull page ${page} failed: HTTP ${res.status}`)
      const next = await res.json()
      const chapters = next?.serverChanges?.chapters
      const sections = next?.serverChanges?.sections
      if (!Array.isArray(chapters) || !Array.isArray(sections)) {
        throw new Error(`Sync pull page ${page} failed: malformed server response`)
      }
      result.serverChanges.chapters = [...(result.serverChanges.chapters ?? []), ...chapters]
      result.serverChanges.sections = [...(result.serverChanges.sections ?? []), ...sections]
      this.log('sync:pull-page', `page ${page}: ${chapters.length} chapters, ${sections.length} sections`)
      cursor = next.pullCursor
    }
  }

  // ── Cloud status ─────────────────────────────────────────────

  async getCloudStatus(): Promise<CloudStatus | null> {
    const token = await this.getToken()
    if (!token) return null
    try {
      const res = await fetch(`${this.getApiUrl()}/sync/status`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (!res.ok) return null
      return await res.json()
    } catch {
      return null
    }
  }

  getLastSyncedAt(): string | null {
    return localStorage.getItem(LAST_SYNCED_KEY)
  }

  /**
   * Force the next sync() call to run as a full sync from epoch.
   * Used after server-side processing finishes producing chapters/sections
   * whose updatedAt may predate the local lastSyncedAt watermark.
   */
  forceFullSyncNext(): void {
    this.hasInitSynced = false
    localStorage.removeItem(LAST_SYNCED_KEY)
  }

  /**
   * Drop the local sync watermark and rolling log. Called on sign-out so a
   * different user on the same browser profile starts from a clean slate.
   *
   * PENDING_VOCAB_DELETES_KEY is deliberately NOT cleared: dropping it would
   * reintroduce the silent-loss path KAN-283 fixed (sign out before the retry
   * lands and the delete is gone for good). A stale id drained under a different
   * user's token just 404s — the backend scopes lookups by userId — and a 404
   * counts as settled, so it self-cleans without touching their data. The
   * same holds for PENDING_BOOK_DELETES_KEY (KAN-349).
   */
  clearLocalSyncState(): void {
    localStorage.removeItem(LAST_SYNCED_KEY)
    localStorage.removeItem(LAST_PUSHED_KEY)
    localStorage.removeItem(SYNC_LOG_KEY)
    // Settings go too, blob and markers both. Leaving the blob makes a second
    // user on this browser look like an unsynced backfill, so their first sync
    // would push the previous user's preferences (and keep their API key) into
    // the new account. With nothing stored they pull their own row (KAN-364).
    try {
      new SettingsService().clearLocalSettings()
    } catch (err) {
      console.warn('[sync] could not clear local settings', err)
    }
  }

  // ── Settings push (KAN-288) ──────────────────────────────────
  //
  // The blob is only sent when this device holds an unpushed change; see the
  // conflict rule documented in settings-service. Reading settings must never
  // be able to fail a sync, so a corrupt store degrades to "push nothing".

  private settingsToPush(): { marker: number; settings: SyncedSettings } | null {
    try {
      const svc = new SettingsService()
      if (!svc.hasPendingSettingsPush()) return null
      // Read the marker BEFORE the request so an edit made mid-flight stays dirty.
      return { marker: svc.getSettingsUpdatedAt(), settings: svc.getSyncPayload() }
    } catch (err) {
      console.warn('[sync] could not read settings for push', err)
      return null
    }
  }

  // ── Book upload ──────────────────────────────────────────────

  async uploadBook(
    file: File | Blob,
    title: string,
    author?: string,
    totalPages?: number,
    mode?: string,
  ): Promise<{ remoteId: string; catalogId: string; coverUrl?: string; jobId?: string; catalogTitle?: string; catalogAuthor?: string }> {
    const token = await this.getToken()
    if (!token) throw new Error('Not authenticated — please sign in to upload books.')

    // The backend only reads a ZIP as an EPUB when the part's name or MIME says
    // so, and browsers leave File.type empty for .epub on systems with no mapping
    // for it. Naming every upload <title>.pdf left such an EPUB with neither
    // signal, so it was rejected as "Only PDF and EPUB files are allowed" (KAN-436).
    const isEpub = file.type === 'application/epub+zip' || (file instanceof File && /\.epub$/i.test(file.name))
    const part = isEpub && file.type !== 'application/epub+zip' ? new Blob([file], { type: 'application/epub+zip' }) : file

    const formData = new FormData()
    formData.append('file', part, `${title}.${isEpub ? 'epub' : 'pdf'}`)
    formData.append('title', title)
    if (author) formData.append('author', author)
    if (totalPages) formData.append('totalPages', String(totalPages))
    if (mode) formData.append('mode', mode)

    const res = await fetch(`${this.getApiUrl()}/books/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    })
    if (!res.ok) {
      // This route answers with TWO error shapes. The handler's own early returns
      // are { error: 'sentence' }, but anything thrown (AppError via nibble-api's
      // errorHandler) is { error: { code, message, status } }. Reading .error
      // blindly stringified that envelope, so every thrown upload error reached
      // the user as "Upload failed: [object Object]" — including the 409 a
      // cross-user processing collision now returns, whose whole point is to tell
      // them to try again shortly (KAN-322).
      const body = await res.json().catch(() => null) as { error?: unknown } | null
      const raw = body?.error
      const nested = (raw as { message?: unknown } | null | undefined)?.message
      const message = typeof raw === 'string' ? raw : typeof nested === 'string' ? nested : ''
      throw new Error(message.trim() || `Upload failed (${res.status})`)
    }
    const data = await res.json()
    // Defense in depth: a 200 with a missing book/catalogEntry (e.g. a failed server-side
    // restore that slipped past res.ok) would otherwise throw an uncaught TypeError on
    // data.book.id with no user-facing error. Surface it as a normal upload failure instead.
    if (!data?.book?.id || !data?.catalogEntry?.id) {
      throw new Error('Upload failed — the server returned an unexpected response. Please try again.')
    }
    return {
      remoteId: data.book.id,
      catalogId: data.catalogEntry.id,
      coverUrl: data.catalogEntry.coverUrl || undefined,
      jobId: data.jobId || undefined,
      catalogTitle: data.catalogEntry.title || undefined,
      catalogAuthor: data.catalogEntry.author || undefined,
    }
  }

  // ── Download PDF from cloud ──────────────────────────────────

  private async downloadPdf(remoteBookId: string, signal?: AbortSignal): Promise<Blob> {
    const token = await this.getToken()
    if (!token) {
      throw new PdfDownloadError('no auth token', null, false)
    }
    let res: Response
    try {
      res = await fetch(`${this.getApiUrl()}/books/${remoteBookId}/download`, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      })
    } catch (err) {
      // AbortError must propagate so destroy()-driven cancels don't get retried.
      if (err instanceof DOMException && err.name === 'AbortError') throw err
      throw new PdfDownloadError(
        `network error: ${err instanceof Error ? err.message : String(err)}`,
        null,
        true,
      )
    }
    if (!res.ok) {
      const transient = res.status >= 500 || res.status === 408 || res.status === 429
      throw new PdfDownloadError(`HTTP ${res.status}`, res.status, transient)
    }
    return await res.blob()
  }

  private async downloadPdfWithRetry(remoteBookId: string, signal?: AbortSignal): Promise<Blob> {
    const backoffsMs = [1000, 3000, 8000]
    let lastErr: unknown
    for (let attempt = 0; attempt <= backoffsMs.length; attempt++) {
      // Bail before doing any work if the sync was already destroyed.
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      try {
        return await this.downloadPdf(remoteBookId, signal)
      } catch (err) {
        lastErr = err
        if (err instanceof DOMException && err.name === 'AbortError') throw err
        const transient = err instanceof PdfDownloadError && err.transient
        if (!transient || attempt === backoffsMs.length) throw err
        this.log(
          'sync:download-retry',
          `${remoteBookId}: attempt ${attempt + 1} failed (${err instanceof Error ? err.message : String(err)}); retrying in ${backoffsMs[attempt]}ms`,
        )
        // Abortable backoff — a destroy() during the wait rejects immediately
        // instead of sleeping through the full 1s/3s/8s.
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, backoffsMs[attempt])
          signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new DOMException('Aborted', 'AbortError'))
          }, { once: true })
        })
      }
    }
    throw lastErr
  }

  // ── Core sync (bidirectional) ────────────────────────────────

  sync(): Promise<SyncResult> {
    if (this.inFlight) {
      this.log('sync:skip', 'already syncing')
      return Promise.resolve({ status: 'skipped', reason: 'in-progress' })
    }
    const run: Promise<SyncResult> = this.runSync().finally(() => {
      if (this.inFlight === run) this.inFlight = null
    })
    this.inFlight = run
    return run
  }

  /** Let any in-flight sync settle first, so this call does a real sync rather than a skip. */
  async syncAfterInFlight(): Promise<SyncResult> {
    while (this.inFlight) await this.inFlight
    return this.sync()
  }

  private async runSync(alreadyRefreshedToken = false): Promise<SyncResult> {
    if (this.isSyncing) {
      this.log('sync:skip', 'already syncing')
      return { status: 'skipped', reason: 'in-progress' }
    }
    const token = await this.getToken()
    if (!token) {
      this.log('sync:skip', 'no token available (not authenticated?)')
      return { status: 'skipped', reason: 'no-token' }
    }

    this.isSyncing = true
    // A sync is committed — open a fresh max-wait window. Writes that land while
    // this request is in flight may not be in its payload, so they deserve a new
    // budget rather than inheriting the elapsed one (KAN-298).
    const dirtyAtStart = this.firstDirtyAt
    this.firstDirtyAt = null
    // Create an AbortController so destroy() can cancel this in-flight sync
    this.abortController = new AbortController()
    const { signal } = this.abortController
    let failedDownloads: Array<{ remoteId: string; title: string }> = []
    try {
      // On first sync after init, always sync from epoch to catch everything (deletions, new books)
      const isInitSync = !this.hasInitSynced
      const lastSyncedAt = isInitSync
        ? '1970-01-01T00:00:00.000Z'
        : (localStorage.getItem(LAST_SYNCED_KEY) || '1970-01-01T00:00:00.000Z')
      // Push only what changed since the last push. This must not reuse the pull
      // cursor: the init pull reads from epoch, and pushing from epoch re-uploaded
      // the whole library on every page load. The new cursor is taken BEFORE the
      // dirty read, so a write landing while the request is in flight stays dirty.
      const pushSinceMs = this.readPushCursor()
      const pushStartedAt = Date.now()
      this.hasInitSynced = true

      this.log('sync:start', isInitSync ? 'full sync (init)' : 'incremental')
      this.emitStatus('syncing', isInitSync ? ':sync --full' : ':sync')

      // Retry parked vocab deletes BEFORE the pull below, so any that settle are
      // already tombstoned in this cycle's serverChanges instead of coming back
      // as active rows (KAN-283). No-ops when the queue is empty.
      await this.drainVocabDeletes(token, signal)
      await this.drainBookDeletes(token, signal)

      const repairedVocab = await this.repairVocabServerBookIds()

      const [dirtyBooks, dirtyChapters, dirtySections, dirtyVocab] = await Promise.all([
        db.books.where('updatedAt').above(pushSinceMs).toArray(),
        db.chapters.where('updatedAt').above(pushSinceMs).toArray(),
        db.sections.where('updatedAt').above(pushSinceMs).toArray(),
        db.vocabulary.where('updatedAt').above(pushSinceMs).toArray(),
      ])
      // Repaired rows go up once regardless of the push cursor, with their own
      // updatedAt: the server's last-write-wins makes an untouched row a no-op
      // and lands any edit that was stranded while the id was wrong.
      const dirtyVocabIds = new Set(dirtyVocab.map(v => v.id))
      dirtyVocab.push(...repairedVocab.filter(v => !dirtyVocabIds.has(v.id)))

      // Build local→remote ID map for books
      const bookRemoteIdMap = new Map<string, string>()
      const allBooks = await db.books.toArray()
      for (const b of allBooks) {
        if (b.remoteId) bookRemoteIdMap.set(b.id, b.remoteId)
      }

      // Transform — only entities whose parent book has a remoteId
      const syncBooks = dirtyBooks
        .filter(b => b.remoteId)
        .map(b => this.bookToSync(b, pushSinceMs))

      const syncChapters = dirtyChapters
        .filter(ch => bookRemoteIdMap.has(ch.bookId))
        .map(ch => this.chapterToSync(ch, bookRemoteIdMap))

      const syncSections = dirtySections
        .filter(sec => bookRemoteIdMap.has(sec.bookId))
        .map(sec => this.sectionToSync(sec, bookRemoteIdMap))

      const syncVocab = dirtyVocab
        .filter(v => !v.bookId || bookRemoteIdMap.has(v.bookId))
        .map(v => this.vocabToSync(v, bookRemoteIdMap))

      this.log('sync:push', `${syncBooks.length} books, ${syncChapters.length} chapters, ${syncSections.length} sections, ${syncVocab.length} vocab`)
      const totalDirty = syncBooks.length + syncChapters.length + syncSections.length + syncVocab.length
      if (totalDirty > 0) {
        this.emitStatus('syncing', `:push ${totalDirty} change${totalDirty === 1 ? '' : 's'}`)
      } else {
        this.emitStatus('syncing', ':pull server changes')
      }

      const pendingSettings = this.settingsToPush()

      const res = await fetch(`${this.getApiUrl()}/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          lastSyncedAt,
          changes: {
            books: syncBooks,
            chapters: syncChapters,
            sections: syncSections,
            vocabulary: syncVocab,
            settings: pendingSettings?.settings ?? null,
            exerciseProgress: [],
          },
        }),
        signal,
      })

      if (res.status === 401) {
        // Always clear the cached token — the JWT was rejected, so it's stale or invalid.
        this.token = null
        if (alreadyRefreshedToken) {
          // Second 401 in the same sync attempt: a fresh token also failed, so the
          // backend is persistently rejecting auth (secret mismatch, clock skew,
          // middleware regression). Surface as a hard failure instead of recursing.
          this.log('sync:error', 'HTTP 401 persisted after token refresh')
          throw new Error('Sync failed: authentication rejected after refresh')
        }
        this.isSyncing = false
        // Awaited so the finally below can't clear isSyncing while the retry runs.
        return await this.runSync(true)
      }

      if (!res.ok) {
        this.log('sync:error', `HTTP ${res.status}`)
        throw new Error(`Sync request failed: HTTP ${res.status}`)
      }

      const result = await res.json()

      // The push landed. Clear the settings dirty flag at the marker captured
      // before the request, so an edit made mid-flight is still pushed next tick.
      // The backend logs-and-continues on a bad settings blob rather than
      // reporting it in failedEntities, so a server-side rejection is only
      // recovered by the next local edit — acceptable for a single-row blob.
      if (pendingSettings) {
        new SettingsService().markSettingsSynced(pendingSettings.marker)
        this.log('sync:settings-push', 'pushed local settings to cloud')
      }

      await this.fetchRemainingPullPages(result, lastSyncedAt, token, signal)

      const serverBooks = (result.serverChanges.books ?? []) as Record<string, unknown>[]

      // Detect what the server has
      const existingRemoteIds = new Set(allBooks.map(b => b.remoteId).filter(Boolean))
      const activeServerBooks = serverBooks.filter(sb => !sb.deletedAt)
      const deletedServerBooks = serverBooks.filter(sb => sb.deletedAt)
      // A book whose delete is still parked is active on the server but gone
      // here on purpose — downloading it would undo the delete (KAN-349).
      const pendingBookDeletes = new Set(this.readPendingBookDeletes())
      const cloudOnlyBooks = activeServerBooks.filter(
        sb => !existingRemoteIds.has(sb.id as string) && !pendingBookDeletes.has(sb.id as string),
      )
      // Only detect hard-deleted books on INIT sync (from epoch) where server returns ALL books.
      // On incremental syncs, missing books just means they weren't modified — NOT deleted.
      const localOnlyBooks = isInitSync
        ? allBooks.filter(b => b.remoteId && !serverBooks.some(sb => sb.id === b.remoteId))
        : []
      // Books that exist locally but server says deleted
      const cloudDeletedBooks = deletedServerBooks.filter(sb => existingRemoteIds.has(sb.id as string))

      this.log('sync:analysis', `cloud-only: ${cloudOnlyBooks.length}, local-only: ${localOnlyBooks.length}, cloud-deleted: ${cloudDeletedBooks.length}`)

      // Check if we need conflict resolution
      // localOnlyBooks counts too: step 1b below deletes them, and 'local' is the
      // only thing that spares them (KAN-421).
      const hasConflict = cloudOnlyBooks.length > 0 || cloudDeletedBooks.length > 0 || localOnlyBooks.length > 0
      let resolution: 'auto' | 'cloud' | 'local' = 'auto'

      if (hasConflict && this.conflictResolver) {
        // Check settings for warn preference
        const settings = new SettingsService().getSettings()
        if (settings.warnBeforeSync) {
          resolution = await this.conflictResolver({
            localOnlyBooks: localOnlyBooks.length,
            cloudOnlyBooks: cloudOnlyBooks.length,
            cloudDeletedBooks: cloudDeletedBooks.length,
          })
        }
      }

      // Apply server changes to existing local entities (updates + reading progress)
      await this.applyServerChanges(result.serverChanges, bookRemoteIdMap, token, signal)

      if (resolution === 'local') {
        // User chose local wins — don't download cloud books or apply deletions
        this.log('sync:resolve', 'local wins — skipping cloud changes')
      } else {
        // Auto or cloud wins — apply deletions and download new books

        // 1a. Remove locally any books the server soft-deleted
        for (const sb of cloudDeletedBooks) {
          const localBook = allBooks.find(b => b.remoteId === (sb.id as string))
          if (localBook) {
            this.log('sync:delete-local', `"${localBook.title}" soft-deleted on cloud`)
            await db.sections.where('bookId').equals(localBook.id).delete()
            await db.chapters.where('bookId').equals(localBook.id).delete()
            await db.vocabulary.where('bookId').equals(localBook.id).delete()
            await db.books.delete(localBook.id)
          }
        }

        // 1b. Remove locally any books that have a remoteId but server doesn't know about
        // (hard-deleted on server — the row is gone, not returned in serverChanges)
        for (const localBook of localOnlyBooks) {
          this.log('sync:delete-local', `"${localBook.title}" no longer on server (hard-deleted)`)
          await db.sections.where('bookId').equals(localBook.id).delete()
          await db.chapters.where('bookId').equals(localBook.id).delete()
          await db.vocabulary.where('bookId').equals(localBook.id).delete()
          await db.books.delete(localBook.id)
        }

        // 2. Download cloud-only books (parallel, concurrency of 3)
        const dlResult = await this.downloadBooksWithProgress(cloudOnlyBooks, result.serverChanges, token, signal)
        failedDownloads = dlResult.failed
      }

      // Per-entity push failures: bump local updatedAt past syncedAt so the next push retries instead of losing the row.
      const failed = result.failedEntities ?? { books: [], chapters: [], sections: [], vocabulary: [] }
      const failedBookIds = (failed.books ?? []) as string[]
      const failedChapterIds = (failed.chapters ?? []) as string[]
      const failedSectionIds = (failed.sections ?? []) as string[]
      const failedVocabIds = (failed.vocabulary ?? []) as string[]
      const failedCount = failedBookIds.length + failedChapterIds.length + failedSectionIds.length + failedVocabIds.length

      if (failedCount > 0) {
        // Must be strictly greater than syncedAt so the row re-enters the next dirty-window after LAST_SYNCED_KEY advances.
        const bumpedAt = Math.max(Date.now(), new Date(result.syncedAt).getTime() + 1)

        // Failed book ids are remoteIds; chapters/sections/vocab share the id with the server.
        const remoteToLocalBook = new Map<string, string>()
        for (const b of allBooks) {
          if (b.remoteId) remoteToLocalBook.set(b.remoteId, b.id)
        }
        for (const remoteId of failedBookIds) {
          const localId = remoteToLocalBook.get(remoteId)
          const local = localId ? await db.books.get(localId) : undefined
          if (!local) continue
          // The field markers go too, or the retry would leave out the title/position it owes.
          const bump: Partial<Book> = { updatedAt: bumpedAt }
          if (this.titleDirty(local, pushSinceMs)) bump.titleUpdatedAt = bumpedAt
          if (this.positionDirty(local, pushSinceMs)) bump.positionUpdatedAt = bumpedAt
          await db.books.update(local.id, bump)
        }
        for (const id of failedChapterIds) {
          await db.chapters.update(id, { updatedAt: bumpedAt })
        }
        for (const id of failedSectionIds) {
          await db.sections.update(id, { updatedAt: bumpedAt })
        }
        for (const id of failedVocabIds) {
          await db.vocabulary.update(id, { updatedAt: bumpedAt })
        }

        this.log('sync:partial', `${failedCount} entit${failedCount === 1 ? 'y' : 'ies'} failed — re-queued for next sync (books:${failedBookIds.length} chapters:${failedChapterIds.length} sections:${failedSectionIds.length} vocab:${failedVocabIds.length})`)
      }

      // Guard against timestamp regression: only update if the new syncedAt is newer.
      // Also stall LAST_SYNCED_KEY when any cloud-only book failed to download — the
      // failed remoteIds must remain in `cloudOnlyBooks` on the next sync so the
      // download is retried instead of being silently skipped.
      const prevSyncedAt = localStorage.getItem(LAST_SYNCED_KEY)
      if (failedDownloads.length === 0 && (!prevSyncedAt || new Date(result.syncedAt) >= new Date(prevSyncedAt))) {
        localStorage.setItem(LAST_SYNCED_KEY, result.syncedAt)
      }
      // The push landed and its failures were re-bumped above (past pushStartedAt),
      // so advance the push cursor — independent of the download stall above.
      // One ms early: the dirty read is strictly `above`, and a write in the same
      // millisecond as pushStartedAt may have missed this payload.
      localStorage.setItem(LAST_PUSHED_KEY, String(pushStartedAt - 1))
      // Re-bumped rows are still unpushed, so keep the service dirty and back off
      // like a failed sync — otherwise nothing retries them and Sign Out wipes
      // them (KAN-403). A row the server rejects every time settles at the 5min ceiling.
      if (failedCount > 0) this.scheduleRetry(dirtyAtStart)
      else this.consecutiveFailures = 0
      this.log('sync:complete', `synced at ${result.syncedAt}`)
      let outcome: SyncResult = { status: 'complete' }
      if (failedDownloads.length > 0) {
        const n = failedDownloads.length
        const titles = failedDownloads.slice(0, 3).map(f => `"${f.title}"`).join(', ')
        const more = n > 3 ? ` and ${n - 3} more` : ''
        const dlMsg = `${n} book${n === 1 ? '' : 's'} failed to download (${titles}${more}) — will retry next sync`
        const reason = failedCount > 0
          ? `${failedCount} item${failedCount === 1 ? '' : 's'} will retry; ${dlMsg}`
          : dlMsg
        this.emitStatus('error', `:sync partial — ${reason}`)
        this.log('sync:download-partial', dlMsg)
        outcome = { status: 'partial', reason }
      } else if (failedCount > 0) {
        const reason = `${failedCount} item${failedCount === 1 ? '' : 's'} will retry`
        this.emitStatus('error', `:sync partial — ${reason}`)
        outcome = { status: 'partial', reason }
      } else {
        this.emitStatus('complete', ':sync complete')
      }

      // Notify listeners (e.g. useBooks) that sync finished so they can refresh
      window.dispatchEvent(new CustomEvent('nibble:sync-complete'))
      return outcome
    } catch (err) {
      // Silently ignore aborted requests (from destroy() cancelling in-flight syncs)
      if (err instanceof DOMException && err.name === 'AbortError') {
        this.log('sync:aborted', 'sync cancelled by destroy()')
        return { status: 'failed', reason: 'sync was cancelled' }
      }
      console.error('[sync] error:', err)
      this.emitStatus('error', ':sync failed')
      if (!signal.aborted) this.scheduleRetry(dirtyAtStart)
      return { status: 'failed', reason: err instanceof Error ? err.message : String(err) }
    } finally {
      this.isSyncing = false
    }
  }

  /**
   * A failed sync never advanced the push cursor, so its rows are still dirty —
   * as are the rows a partial sync re-bumped (KAN-403) —
   * but firstDirtyAt was cleared when it started, which made flushPending (Sign
   * Out) and the tab-hidden flush believe nothing was pending, and nothing
   * retried until the next local write (KAN-402). Mark the service dirty again
   * and arm a backoff retry.
   */
  private scheduleRetry(dirtyAtStart: number | null) {
    const now = Date.now()
    this.firstDirtyAt = Math.min(dirtyAtStart ?? now, this.firstDirtyAt ?? now)
    this.consecutiveFailures++
    // A write that landed mid-flight already armed the debounce; it retries sooner.
    if (this.debounceTimer) return
    const delay = Math.min(SYNC_RETRY_BASE_MS * 2 ** (this.consecutiveFailures - 1), SYNC_RETRY_MAX_MS)
    this.log('sync:retry', `attempt ${this.consecutiveFailures} failed — retrying in ${Math.round(delay / 1000)}s`)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.sync()
    }, delay)
  }

  // ── Force upload: override cloud with local ──────────────────

  async forceUpload(): Promise<SyncResult> {
    // An in-flight sync would turn ours into a skip and then write its own
    // cursors over the reset below, so the full push never happened (KAN-342).
    while (this.inFlight) await this.inFlight
    // Reset both cursors to epoch so ALL local entities are sent. No await
    // between here and sync(), which claims inFlight synchronously.
    localStorage.setItem(LAST_SYNCED_KEY, '1970-01-01T00:00:00.000Z')
    localStorage.setItem(LAST_PUSHED_KEY, '0')
    return this.sync()
  }

  private readPushCursor(): number {
    const pushed = Number(localStorage.getItem(LAST_PUSHED_KEY) ?? NaN)
    if (Number.isFinite(pushed)) return pushed
    // A browser from before the push cursor existed: its pull watermark is the
    // best bound it has (the pre-cursor code pushed against it on incremental syncs).
    const synced = Date.parse(localStorage.getItem(LAST_SYNCED_KEY) ?? '')
    return Number.isFinite(synced) ? synced : 0
  }

  /**
   * Before KAN-350, Download from Cloud stored vocab with the SERVER book id,
   * which the push filter drops and the delete cascades never match. Rewrite
   * any such row to its book's local id. Returns the rewritten rows.
   */
  private async repairVocabServerBookIds(): Promise<VocabEntry[]> {
    const remoteToLocal = new Map<string, string>()
    for (const b of await db.books.toArray()) {
      if (b.remoteId && b.remoteId !== b.id) remoteToLocal.set(b.remoteId, b.id)
    }
    if (remoteToLocal.size === 0) return []
    const stale = await db.vocabulary.where('bookId').anyOf([...remoteToLocal.keys()]).toArray()
    for (const v of stale) {
      v.bookId = remoteToLocal.get(v.bookId!)
      await db.vocabulary.update(v.id, { bookId: v.bookId })
    }
    if (stale.length > 0) this.log('sync:vocab-repair', `${stale.length} vocab row(s) re-linked to their local book`)
    return stale
  }

  // ── Download from cloud: pull all server data ────────────────

  async downloadFromCloud(): Promise<{ booksDownloaded: number }> {
    // An in-flight sync() keeps downloading its own snapshot of cloud-only
    // books after the wipe below, and a sync that starts mid-download reads a
    // half-empty library — either way a book lands twice (KAN-370). Wait it
    // out, then hold the sync lock for the whole download.
    while (this.inFlight) await this.inFlight
    // No await between the loop and claiming inFlight, same as forceUpload().
    const run = this.runDownloadFromCloud()
    const lock: Promise<SyncResult> = run.then(
      (): SyncResult => ({ status: 'complete' }),
      (err): SyncResult => ({ status: 'failed', reason: err instanceof Error ? err.message : String(err) }),
    ).finally(() => {
      if (this.inFlight === lock) this.inFlight = null
    })
    this.inFlight = lock
    return run
  }

  private async runDownloadFromCloud(): Promise<{ booksDownloaded: number }> {
    const token = await this.getToken()
    if (!token) return { booksDownloaded: 0 }

    // This bootstrap is the loudest resurrection path (it re-adds every active
    // server vocab row), so settle any parked deletes first (KAN-283).
    await this.drainVocabDeletes(token)
    await this.drainBookDeletes(token)

    // Fetch + parse + shape-validate BEFORE touching local IDB. If any of
    // (network, non-2xx, parse, malformed payload) fails we throw with the
    // user's library completely untouched — no recovery path needed.
    const res = await fetch(`${this.getApiUrl()}/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      // settings stays null on purpose: this path wipes local books/chapters/
      // sections/vocab in favour of the cloud, so pushing local settings up
      // first would invert its own cloud-wins contract. The pulled row is
      // force-applied below instead (KAN-288).
      body: JSON.stringify({
        lastSyncedAt: '1970-01-01T00:00:00.000Z',
        changes: { books: [], chapters: [], sections: [], vocabulary: [], settings: null, exerciseProgress: [] },
      }),
    })

    if (!res.ok) throw new Error(`Sync failed: ${res.status}`)

    const result = await res.json()
    const serverBooks = result?.serverChanges?.books
    const serverVocab = result?.serverChanges?.vocabulary
    if (!Array.isArray(serverBooks) || !Array.isArray(serverVocab)) {
      throw new Error('Sync failed: malformed server response')
    }
    await this.fetchRemainingPullPages(result, '1970-01-01T00:00:00.000Z', token)
    // Deletes still queued after the drains above (offline / server down) would
    // otherwise be re-downloaded as active rows — hold them out until they land.
    const stillPendingBookDeletes = new Set(this.readPendingBookDeletes())
    const activeBooks = (serverBooks as Record<string, unknown>[]).filter(
      (sb) => !sb.deletedAt && !stillPendingBookDeletes.has(sb.id as string),
    )
    const stillPendingDeletes = new Set(this.readPendingVocabDeletes())
    const activeVocab = (serverVocab as Record<string, unknown>[]).filter(
      (sv) =>
        !sv.deletedAt &&
        !stillPendingDeletes.has(sv.id as string) &&
        !stillPendingBookDeletes.has(sv.bookId as string),
    )

    // Past this point, the cloud payload is valid — commit to replacing local
    // data. Wipe atomically so the four tables can't end up half-cleared.
    await db.transaction('rw', [db.books, db.chapters, db.sections, db.vocabulary], async () => {
      await db.sections.clear()
      await db.chapters.clear()
      await db.vocabulary.clear()
      await db.books.clear()
    })

    // Create local books from cloud (parallel, concurrency of 3)
    const { succeeded: booksDownloaded, failed: failedDownloads, created: remoteToLocal } =
      await this.downloadBooksWithProgress(activeBooks, result.serverChanges, token)

    // Download vocabulary (active rows only — server returns soft-deleted vocab
    // so the incremental sync path can mirror tombstones; bootstrap must skip them)
    let failedVocabCount = 0
    for (const sv of activeVocab) {
      // Books get a fresh local id, so map the server bookId like the
      // incremental pull does — a raw server id is never pushed and never
      // matched by the delete cascades (KAN-350). Vocab of a book that failed
      // to download is skipped; the partial-download error asks for a retry.
      const remoteBookId = sv.bookId as string | undefined
      const localBookId = remoteBookId ? remoteToLocal.get(remoteBookId) : undefined
      if (remoteBookId && !localBookId) continue
      try {
        await db.vocabulary.add({
          id: sv.id as string,
          word: sv.word as string,
          pronunciation: (sv.pronunciation as string) ?? '',
          translation: (sv.translation as string) ?? '',
          targetLanguage: (sv.targetLanguage as string) ?? '',
          contextSentence: (sv.contextSentence as string) ?? '',
          explanation: (sv.explanation as string) ?? null,
          bookTitle: (sv.bookTitle as string) ?? '',
          sectionTitle: (sv.sectionTitle as string) ?? '',
          pageNumber: (sv.page as number) ?? 0,
          bookId: localBookId,
          reviewCount: (sv.reviewCount as number) ?? 0,
          lastReviewedAt: sv.lastReviewedAt ? new Date(sv.lastReviewedAt as string).getTime() : null,
          createdAt: sv.createdAt ? new Date(sv.createdAt as string).getTime() : Date.now(),
          updatedAt: new Date(sv.updatedAt as string).getTime(),
        } as VocabEntry)
      } catch (err) {
        failedVocabCount++
        console.warn('Skipped vocab entry on bootstrap:', sv.word, err)
      }
    }

    // Restore preferences too — "Download from Cloud" is the new-device path,
    // and settings are exactly what silently reset before KAN-288. Forced past
    // the dirty check because the cloud is authoritative here. Guarded so a
    // malformed settings row can't fail a download that already succeeded.
    try {
      if (new SettingsService().applyServerSettings(result?.serverChanges?.settings, { force: true })) {
        this.log('sync:settings-pull', 'restored settings from cloud')
      }
    } catch (err) {
      console.warn('[sync] could not restore settings from cloud', err)
    }

    // Stall LAST_SYNCED_KEY if anything failed — every failed entity has an
    // updatedAt before result.syncedAt, so advancing the watermark would make
    // them invisible to future incremental syncs. Mirrors the same guard in
    // sync() at lines 517-524.
    if (failedDownloads.length === 0 && failedVocabCount === 0) {
      localStorage.setItem(LAST_SYNCED_KEY, result.syncedAt)
    }

    if (failedDownloads.length > 0 || failedVocabCount > 0) {
      const n = failedDownloads.length
      const titles = failedDownloads.slice(0, 3).map(f => `"${f.title}"`).join(', ')
      const more = n > 3 ? ` and ${n - 3} more` : ''
      const parts: string[] = []
      if (n > 0) parts.push(`${n} book${n === 1 ? '' : 's'} failed (${titles}${more})`)
      if (failedVocabCount > 0) parts.push(`${failedVocabCount} vocab entr${failedVocabCount === 1 ? 'y' : 'ies'} failed`)
      const detail = parts.join('; ')
      this.log('sync:download-partial', detail)
      this.emitStatus('error', `:download partial — ${detail} — try Download again`)
    }

    return { booksDownloaded }
  }

  // ── Download books with progress and concurrency ──────────────

  private async downloadBooksWithProgress(
    books: Record<string, unknown>[],
    serverChanges: { chapters?: Record<string, unknown>[]; sections?: Record<string, unknown>[] },
    token: string,
    signal?: AbortSignal,
  ): Promise<{ succeeded: number; failed: Array<{ remoteId: string; title: string }>; created: Map<string, string> }> {
    // remoteId → local id of every book written to IndexedDB
    const created = new Map<string, string>()
    const total = books.length
    if (total === 0) return { succeeded: 0, failed: [], created }

    let processed = 0
    let succeeded = 0
    const failed: Array<{ remoteId: string; title: string }> = []
    const CONCURRENCY = 3

    this.emitStatus('syncing', `:pull 0/${total} books`, { current: 0, total })

    // Process in batches of CONCURRENCY
    for (let i = 0; i < total; i += CONCURRENCY) {
      const batch = books.slice(i, i + CONCURRENCY)
      const results = await Promise.allSettled(
        batch.map(async (sb) => {
          const remoteId = sb.id as string
          this.log('sync:download', `"${sb.customTitle || remoteId}"`)
          return this.createLocalBookFromServer(sb, serverChanges, token, signal)
        }),
      )

      for (let j = 0; j < results.length; j++) {
        processed++
        const sb = batch[j]
        const result = results[j]
        const title = (sb.customTitle as string) || 'book'
        if (result.status === 'rejected') {
          this.log('sync:download-error', `${sb.id}: ${result.reason}`)
          failed.push({ remoteId: sb.id as string, title })
        } else {
          succeeded++
          created.set(sb.id as string, result.value)
        }
        this.emitStatus('syncing', `:pull "${title}" (${processed}/${total})`, { current: processed, total })
      }
    }

    return { succeeded, failed, created }
  }

  // ── Create a local book from server data ──────────────────────

  private async createLocalBookFromServer(
    sb: Record<string, unknown>,
    serverChanges: { chapters?: Record<string, unknown>[]; sections?: Record<string, unknown>[] },
    token: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const remoteId = sb.id as string

    // Fetch catalog first — we need `format` to decide whether to download
    // the source file. EPUBs skip the blob entirely; their text lives in sections.
    const customTitle = (sb.customTitle as string) || ''
    let title = customTitle || 'Untitled'
    let author = ''
    let format: 'pdf' | 'epub' = 'pdf'
    let catalogCoverUrl: string | null = null
    try {
      const summaryRes = await fetch(`${this.getApiUrl()}/books/${remoteId}/summary`, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      })
      if (summaryRes.ok) {
        const summary = await summaryRes.json()
        // The user's own rename wins over the shared catalog title — matching what
        // applyServerChanges does (`sb.customTitle || local.title`). Letting the catalog
        // win here silently discarded the rename on every fresh device / Download from
        // cloud. author, format and coverUrl still come from the catalog: no per-user column.
        title = customTitle || summary.catalog?.title || title
        author = summary.catalog?.author || ''
        if (summary.catalog?.format === 'epub') format = 'epub'
        catalogCoverUrl = summary.catalog?.coverUrl ?? null
      }
    } catch { /* use defaults */ }

    // PDFs: download the blob so the viewer can render offline. EPUBs don't
    // need the source file locally — all text already lives in sections.
    let pdfBlob: Blob | undefined
    let coverImage: string | null = catalogCoverUrl
    if (format === 'pdf') {
      pdfBlob = await this.downloadPdfWithRetry(remoteId, signal)
      if (!coverImage) {
        try {
          const { PDFService } = await import('./pdf-service')
          const pdfSvc = new PDFService()
          coverImage = await pdfSvc.renderPageToImage(pdfBlob, 1, 1.5)
        } catch { /* no cover, that's fine */ }
      }
    }

    // Final guard before touching IndexedDB: if the sync was destroyed while the
    // summary/blob fetches were in flight (and an AbortError was swallowed by the
    // summary try/catch, or the book is an EPUB with no blob download), do NOT
    // write this book — a post-destroy write can leak the prior user's book into
    // the next session after clearLocalSyncState().
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')

    // Something else already wrote this book while our fetches were in flight
    // — a second row with the same remoteId duplicates the library card (KAN-370).
    const existing = await db.books.where('remoteId').equals(remoteId).first()
    if (existing) {
      this.log('sync:download-skip', `"${title}" already exists locally`)
      return existing.id
    }

    const localId = uuid()
    const now = Date.now()
    await db.books.add({
      id: localId,
      title,
      author,
      totalPages: (sb.totalPages as number) ?? 0,
      format,
      pdfBlob,
      coverImage,
      structureSource: (sb.structureSource as Book['structureSource']) || 'native',
      processingStatus: (sb.processingStatus as Book['processingStatus']) || 'complete',
      createdAt: sb.createdAt ? new Date(sb.createdAt as string).getTime() : now,
      updatedAt: serverStamp(sb.updatedAt, now),
      serverUpdatedAt: sb.updatedAt ? new Date(sb.updatedAt as string).getTime() : undefined,
      lastReadAt: sb.lastReadAt ? new Date(sb.lastReadAt as string).getTime() : null,
      lastAccessedSectionId: (sb.lastAccessedSectionId as string) ?? null,
      lastAccessedScrollProgress: sb.lastAccessedScrollProgress != null
        ? percentFromServer(sb.lastAccessedScrollProgress as number) // 0-1 → 0-100
        : null,
      lastAccessedWordIndex: (sb.lastAccessedWordIndex as number) ?? null,
      // The server has no completedAt column; derived from the sections below (KAN-386).
      completedAt: null,
      remoteId,
      catalogId: sb.catalogId as string,
    })

    // Create chapters (skip soft-deleted — see vocab note above)
    const serverChapters = (serverChanges.chapters ?? []).filter(
      (ch: Record<string, unknown>) => ch.bookId === remoteId && !ch.deletedAt
    )
    for (const sch of serverChapters) {
      // A row with this server-assigned id may already exist (re-run download,
      // concurrent tab, or the vocab-add syncNow carve-out racing this download).
      // A ConstraintError is benign — same row, same desired end state. Swallow it
      // so one duplicate id doesn't abort the whole book's structure download.
      await db.chapters.add({
        id: sch.id as string,
        bookId: localId,
        title: (sch.title as string) || '',
        order: (sch.sortOrder as number) ?? 0,
        startPage: (sch.startPage as number) ?? 0,
        endPage: (sch.endPage as number) ?? 0,
        updatedAt: serverStamp(sch.updatedAt, now),
      }).catch((err: { name?: string }) => {
        if (err?.name !== 'ConstraintError') throw err
        console.warn('Skipped duplicate chapter during download:', sch.id, err)
      })
    }

    // Create sections (skip soft-deleted — see vocab note above)
    const serverSections = (serverChanges.sections ?? []).filter(
      (sec: Record<string, unknown>) => sec.bookId === remoteId && !sec.deletedAt
    )
    for (const ss of serverSections) {
      // ConstraintError swallowed for the same duplicate-id reason as the chapter
      // loop above — keep the download resilient instead of aborting the book.
      await db.sections.add({
        id: ss.id as string,
        chapterId: ss.chapterId as string,
        bookId: localId,
        title: (ss.title as string) || '',
        order: (ss.sortOrder as number) ?? 0,
        startPage: (ss.startPage as number) ?? 0,
        endPage: (ss.endPage as number) ?? 0,
        extractedText: (ss.extractedText as string) ?? null,
        richContent: (ss.richContent as string) ?? null,
        isRead: (ss.isRead as boolean) ?? false,
        readAt: ss.readAt ? new Date(ss.readAt as string).getTime() : null,
        lastPageViewed: (ss.lastPageViewed as number) ?? null,
        scrollProgress: percentFromServer((ss.scrollProgress as number) ?? 0),
        updatedAt: serverStamp(ss.updatedAt, now),
      }).catch((err: { name?: string }) => {
        if (err?.name !== 'ConstraintError') throw err
        console.warn('Skipped duplicate section during download:', ss.id, err)
      })
    }
    await this.deriveCompletedAt(localId)

    return localId
  }

  // completedAt is local-only (no server column), so every path that writes
  // section read state from the server has to re-derive it the way markAsRead /
  // markAsUnread do. Same serialization as the repository methods. The book's
  // updatedAt is deliberately left alone: completedAt never goes up, so a bump
  // would only make the next push resend an unchanged book.
  private async deriveCompletedAt(bookId: string): Promise<void> {
    await db.transaction('rw', [db.sections, db.books], async () => {
      const book = await db.books.get(bookId)
      if (!book) return
      const sections = await db.sections.where('bookId').equals(bookId).toArray()
      if (sections.length === 0) return
      const complete = sections.every(s => s.isRead)
      if (complete && !book.completedAt) {
        const lastReadAt = Math.max(0, ...sections.map(s => s.readAt ?? 0))
        await db.books.update(bookId, { completedAt: lastReadAt || Date.now() })
      } else if (!complete && book.completedAt) {
        await db.books.update(bookId, { completedAt: null })
      }
    })
  }

  // ── Best-effort sync on tab close ────────────────────────────

  private flushSync() {
    const token = this.token
    if (!token) return
    const lastSyncedAt = localStorage.getItem(LAST_SYNCED_KEY) || '1970-01-01T00:00:00.000Z'
    try {
      // A preference changed inside the 30s debounce window would otherwise die
      // with the tab — this is its last chance to reach the cloud (KAN-288).
      const pendingSettings = this.settingsToPush()
      fetch(`${this.getApiUrl()}/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          lastSyncedAt,
          changes: { books: [], chapters: [], sections: [], vocabulary: [], settings: pendingSettings?.settings ?? null, exerciseProgress: [] },
        }),
        keepalive: true,
      })
      // Fire-and-forget: the response never arrives before unload, so the dirty
      // flag is left set. Worst case the next session re-pushes identical values.
    } catch {
      // best effort
    }
  }

  // ── Transforms: Local → Backend ──────────────────────────────

  private bookToSync(book: Book, pushSinceMs: number): Record<string, unknown> {
    // structureSource and processingStatus are backend-managed — the server rejects
    // client writes on these, and they already flow server→client via applyServerChanges.
    // coverImage stays local: it is usually a page-1 PNG data: URL rendered on this
    // device, far too large to push on every sync or store in books.cover_url.
    //
    // The server applies a newer book push to every field it carries, so only the
    // fields THIS device changed since the last push go up; an absent field keeps its
    // server value. Sending them all let a device that was only reading revert a
    // rename made elsewhere, and a rename revert another device's position (KAN-443).
    const out: Record<string, unknown> = {
      id: book.remoteId,
      updatedAt: new Date(book.updatedAt).toISOString(),
    }
    // Capped so a title stored over the server bound drains instead of failing the
    // whole row, position included, on every sync (KAN-445).
    if (this.titleDirty(book, pushSinceMs)) out.customTitle = capBookField(book.title)
    if (this.positionDirty(book, pushSinceMs)) {
      out.lastReadAt = book.lastReadAt ? new Date(book.lastReadAt).toISOString() : null
      out.lastAccessedSectionId = book.lastAccessedSectionId ?? null
      out.lastAccessedScrollProgress = (book.lastAccessedScrollProgress ?? 0) / 100 // 0-100 → 0-1
      out.lastAccessedWordIndex = book.lastAccessedWordIndex ?? null
    }
    return out
  }

  // An epoch cursor (first push from this browser, Force Upload) sends every field.
  private titleDirty(book: Book, pushSinceMs: number): boolean {
    return pushSinceMs <= 0 || (book.titleUpdatedAt ?? 0) > pushSinceMs
  }

  private positionDirty(book: Book, pushSinceMs: number): boolean {
    return pushSinceMs <= 0 || (book.positionUpdatedAt ?? book.lastReadAt ?? 0) > pushSinceMs
  }

  // Pages are 1-based; 0 is the local stand-in for the server's NULL page (the
  // model has no null, so the download writes `?? 0`). Send it back as NULL —
  // nibble-api's sync bounds filter rejects a non-positive page, which re-queued
  // the row and failed it again on every sync.
  private pageToSync(page: number | null | undefined): number | null {
    return page && page > 0 ? page : null
  }

  private chapterToSync(ch: Chapter, bookMap: Map<string, string>): Record<string, unknown> {
    return {
      id: ch.id,
      bookId: bookMap.get(ch.bookId),
      title: ch.title,
      startPage: this.pageToSync(ch.startPage),
      endPage: this.pageToSync(ch.endPage),
      sortOrder: ch.order,
      updatedAt: new Date(ch.updatedAt).toISOString(),
    }
  }

  private sectionToSync(sec: Section, bookMap: Map<string, string>): Record<string, unknown> {
    return {
      id: sec.id,
      bookId: bookMap.get(sec.bookId),
      chapterId: sec.chapterId,
      title: sec.title,
      startPage: this.pageToSync(sec.startPage),
      endPage: this.pageToSync(sec.endPage),
      isRead: sec.isRead,
      readAt: sec.readAt ? new Date(sec.readAt).toISOString() : null,
      lastPageViewed: sec.lastPageViewed ?? null,
      scrollProgress: (sec.scrollProgress ?? 0) / 100, // 0-100 → 0-1
      sortOrder: sec.order,
      sectionType: 'content',
      extractedText: sec.extractedText ?? null,
      updatedAt: new Date(sec.updatedAt).toISOString(),
    }
  }

  private vocabToSync(v: VocabEntry, bookMap: Map<string, string>): Record<string, unknown> {
    return {
      id: v.id,
      bookId: v.bookId ? bookMap.get(v.bookId) ?? null : null,
      word: v.word,
      pronunciation: v.pronunciation ?? null,
      translation: v.translation ?? null,
      targetLanguage: v.targetLanguage ?? null,
      // Capped to the server bound so rows saved uncapped before KAN-377 drain
      // instead of failing and re-queuing on every sync.
      contextSentence: v.contextSentence != null ? capVocabContext(v.contextSentence, v.word) : null,
      explanation: v.explanation ?? null,
      bookTitle: v.bookTitle != null ? capBookField(v.bookTitle) : null,
      sectionTitle: v.sectionTitle != null ? capBookField(v.sectionTitle) : null,
      page: v.pageNumber ?? null,
      reviewCount: v.reviewCount ?? 0,
      lastReviewedAt: v.lastReviewedAt ? new Date(v.lastReviewedAt).toISOString() : null,
      updatedAt: new Date(v.updatedAt).toISOString(),
    }
  }

  // An EPUB upload writes its local row with no author, cover or page count and
  // leaves them to the backend, which fills the catalog as the job finishes. Only
  // a downloaded book ever read the catalog, so the uploading device kept the
  // placeholders forever (KAN-433). Fill the fields that are still empty — never
  // a cover or author the user set — and leave updatedAt alone: these are
  // backend-managed, so there is nothing to push. A failed fetch writes nothing,
  // and totalPages stays 0, so the next full sync tries again.
  private async fillCatalogFields(
    localId: string,
    sb: Record<string, unknown>,
    token: string,
    signal?: AbortSignal,
  ): Promise<void> {
    let catalog: { author?: string | null; coverUrl?: string | null } | undefined
    try {
      const res = await fetch(`${this.getApiUrl()}/books/${sb.id as string}/summary`, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      })
      if (!res.ok) return
      catalog = (await res.json()).catalog ?? undefined
    } catch {
      return
    }
    if (!catalog || signal?.aborted) return
    const totalPages = (sb.totalPages as number) || 0
    await db.books.where('id').equals(localId).modify((row) => {
      if (!row.author && catalog.author) row.author = catalog.author
      if (!row.coverImage && catalog.coverUrl) row.coverImage = catalog.coverUrl
      if (!row.totalPages && totalPages > 0) row.totalPages = totalPages
    })
  }

  // ── Apply server changes to existing local entities ──────────

  private async applyServerChanges(
    serverChanges: {
      books?: Record<string, unknown>[]
      chapters?: Record<string, unknown>[]
      sections?: Record<string, unknown>[]
      vocabulary?: Record<string, unknown>[]
      settings?: Record<string, unknown> | null
    },
    bookRemoteIdMap: Map<string, string>,
    token?: string,
    signal?: AbortSignal,
  ) {
    // Still this sync's push cursor: it only advances after the pull is applied.
    const pushSinceMs = this.readPushCursor()
    const remoteToLocal = new Map<string, string>()
    for (const [localId, remoteId] of bookRemoteIdMap) {
      remoteToLocal.set(remoteId, localId)
    }

    // Update existing books
    for (const sb of serverChanges.books ?? []) {
      const localId = remoteToLocal.get(sb.id as string)
      if (!localId) continue
      const local = await db.books.get(localId)
      if (!local) continue
      const serverUpdated = new Date(sb.updatedAt as string).getTime()
      // Record the server's own clock value unconditionally — deliberately OUTSIDE the
      // `serverUpdated > local.updatedAt` convergence gate below. That gate never fires for
      // a browser clock running ahead of the server, which is what made the structure-save
      // optimistic lock reject the legitimate single-tab writer forever (KAN-304).
      if (Number.isFinite(serverUpdated) && local.serverUpdatedAt !== serverUpdated) {
        await db.books.update(localId, { serverUpdatedAt: serverUpdated })
      }
      // Always update processingStatus from server (processing → complete transition)
      const serverProcessingStatus = sb.processingStatus as Book['processingStatus'] | undefined
      if (serverProcessingStatus === 'complete' && local.processingStatus === 'processing') {
        await db.books.update(localId, { processingStatus: 'complete', updatedAt: serverUpdated })
      }
      if (serverUpdated > local.updatedAt) {
        await db.books.update(localId, {
          title: (sb.customTitle as string) || local.title,
          coverImage: (sb.coverUrl as string) || local.coverImage,
          structureSource: (sb.structureSource as Book['structureSource']) || local.structureSource,
          processingStatus: (sb.processingStatus as Book['processingStatus']) || local.processingStatus,
          lastReadAt: sb.lastReadAt ? new Date(sb.lastReadAt as string).getTime() : local.lastReadAt,
          lastAccessedSectionId: (sb.lastAccessedSectionId as string) ?? local.lastAccessedSectionId,
          lastAccessedScrollProgress: sb.lastAccessedScrollProgress != null
            ? percentFromServer(sb.lastAccessedScrollProgress as number) // 0-1 → 0-100
            : local.lastAccessedScrollProgress,
          lastAccessedWordIndex: (sb.lastAccessedWordIndex as number) ?? local.lastAccessedWordIndex,
          updatedAt: serverUpdated,
        })
      } else if (sb.customTitle && sb.customTitle !== local.title && !this.titleDirty(local, pushSinceMs)) {
        // Unless this device has a rename it hasn't pushed, the server's title is the
        // current one. A device that kept reading after a rename elsewhere has a newer
        // updatedAt than the server row, so the gate above never let the rename in (KAN-443).
        // No updatedAt bump: this is the server's own value, not a local edit.
        await db.books.update(localId, { title: sb.customTitle as string })
      }
      // Must run after the update above, which writes the stale local.coverImage back.
      if (token && serverProcessingStatus === 'complete' && local.format === 'epub' && !local.totalPages) {
        await this.fillCatalogFields(localId, sb, token, signal)
      }
    }

    // Update/create/delete chapters
    for (const sch of serverChanges.chapters ?? []) {
      const chapterId = sch.id as string
      if (sch.deletedAt) {
        // Cascade-delete sections so the chapter doesn't leave orphaned rows in the accordion
        await db.sections.where('chapterId').equals(chapterId).delete()
        await db.chapters.delete(chapterId)
        continue
      }
      const remoteBookId = sch.bookId as string
      const localBookId = remoteToLocal.get(remoteBookId)
      if (!localBookId) continue
      const local = await db.chapters.get(chapterId)
      if (!local) {
        // A concurrent writer (other tab, or the vocab-add carve-out racing the
        // debounced sync) can insert the same id between the get() and the add().
        // A ConstraintError here is benign — same row, same desired end state.
        // Swallow it and continue so LAST_SYNCED_KEY can still advance and we
        // don't get stuck replaying this serverChanges window forever.
        await db.chapters.add({
          id: chapterId,
          bookId: localBookId,
          title: (sch.title as string) || '',
          order: (sch.sortOrder as number) ?? 0,
          startPage: (sch.startPage as number) ?? 0,
          endPage: (sch.endPage as number) ?? 0,
          updatedAt: serverStamp(sch.updatedAt, Date.now()),
        }).catch((err: { name?: string }) => {
          if (err?.name !== 'ConstraintError') throw err
          console.warn('Skipped duplicate chapter during sync apply:', chapterId, err)
        })
      } else {
        const serverUpdated = new Date(sch.updatedAt as string).getTime()
        if (serverUpdated > local.updatedAt) {
          await db.chapters.update(chapterId, {
            title: (sch.title as string) || local.title,
            order: (sch.sortOrder as number) ?? local.order,
            startPage: (sch.startPage as number) ?? local.startPage,
            endPage: (sch.endPage as number) ?? local.endPage,
            updatedAt: serverUpdated,
          })
        }
      }
    }

    // Update/create/delete sections
    // Books whose read state this pull changed. completedAt is local-only (no
    // server column), so the pull has to re-derive it the way markAsRead /
    // markAsUnread do, or the library badge goes stale across devices (KAN-385).
    const readStateBooks = new Set<string>()
    for (const ss of serverChanges.sections ?? []) {
      if (ss.deletedAt) {
        await db.sections.delete(ss.id as string)
        continue
      }
      const remoteBookId = ss.bookId as string
      const localBookId = remoteToLocal.get(remoteBookId)
      const local = await db.sections.get(ss.id as string)
      if (!local && localBookId) {
        // Create new section from server. ConstraintError swallowed for the same
        // concurrent-writer reason as the chapter branch above.
        await db.sections.add({
          id: ss.id as string,
          chapterId: ss.chapterId as string,
          bookId: localBookId,
          title: (ss.title as string) || '',
          order: (ss.sortOrder as number) ?? 0,
          startPage: (ss.startPage as number) ?? 0,
          endPage: (ss.endPage as number) ?? 0,
          extractedText: (ss.extractedText as string) ?? null,
          richContent: (ss.richContent as string) ?? null,
          isRead: (ss.isRead as boolean) ?? false,
          readAt: ss.readAt ? new Date(ss.readAt as string).getTime() : null,
          lastPageViewed: (ss.lastPageViewed as number) ?? null,
          scrollProgress: percentFromServer((ss.scrollProgress as number) ?? 0),
          updatedAt: serverStamp(ss.updatedAt, Date.now()),
        }).catch((err: { name?: string }) => {
          if (err?.name !== 'ConstraintError') throw err
          console.warn('Skipped duplicate section during sync apply:', ss.id, err)
        })
        readStateBooks.add(localBookId)
      } else if (local) {
        // Update existing section (reading progress merge)
        const serverUpdated = new Date(ss.updatedAt as string).getTime()
        if (serverUpdated > local.updatedAt) {
          if (local.isRead !== ss.isRead) readStateBooks.add(local.bookId)
          await db.sections.update(ss.id as string, {
            // Server row is authoritatively newer (gated above), so read-state is
            // last-write-wins — NOT monotonic. A previous `server || local` OR
            // meant a newer isRead:false could never win (false||true=true),
            // stranding the "Mark as Unread" toolbar action across devices (KAN-240).
            // readAt likewise clears to null when the server cleared it.
            // scrollProgress too: it is the last position, and Math.max here
            // turned this device's own scroll-back (pushed, then pulled at the
            // server's newer stamp) back into the old higher value (KAN-439).
            isRead: ss.isRead as boolean,
            readAt: ss.readAt ? new Date(ss.readAt as string).getTime() : null,
            scrollProgress: ss.scrollProgress != null
              ? percentFromServer(ss.scrollProgress as number)
              : local.scrollProgress,
            lastPageViewed: (ss.lastPageViewed as number) ?? local.lastPageViewed,
            extractedText: (ss.extractedText as string) ?? local.extractedText,
            richContent: (ss.richContent as string) ?? local.richContent,
            updatedAt: serverUpdated,
          })
        }
      }
    }

    for (const bookId of readStateBooks) {
      await this.deriveCompletedAt(bookId)
    }

    // Update/create/delete vocabulary
    // A delete whose backend call has not settled yet leaves the server row
    // ACTIVE, so re-adding it below is exactly the resurrection KAN-283
    // describes. Skip those ids until drainVocabDeletes() clears them.
    const pendingVocabDeletes = new Set(this.readPendingVocabDeletes())
    for (const sv of serverChanges.vocabulary ?? []) {
      if (sv.deletedAt) {
        await db.vocabulary.delete(sv.id as string)
        continue
      }
      if (pendingVocabDeletes.has(sv.id as string)) continue
      // Mirror chapter/section pattern: server sends bookId as the server uuid;
      // map it to the local uuid so future where('bookId').equals(localId)
      // queries (e.g. BookRepository.delete cascade) match on this device.
      // If the parent book was just locally deleted in the same sync cycle,
      // remoteToLocal won't have it — skip the insert so vocab orphans from
      // a soft-deleted server book don't resurrect here.
      const remoteBookId = sv.bookId as string | undefined
      const localBookId = remoteBookId ? remoteToLocal.get(remoteBookId) : undefined
      if (remoteBookId && !localBookId) continue
      const local = await db.vocabulary.get(sv.id as string)
      if (!local) {
        // Vocab is the carve-out that bypasses the 30s debounce (see
        // VocabService.add), making the cross-tab race here the most likely
        // ConstraintError source. Swallow and continue.
        await db.vocabulary.add({
          id: sv.id as string,
          word: sv.word as string,
          pronunciation: (sv.pronunciation as string) ?? '',
          translation: (sv.translation as string) ?? '',
          targetLanguage: (sv.targetLanguage as string) ?? '',
          contextSentence: (sv.contextSentence as string) ?? '',
          explanation: (sv.explanation as string) ?? null,
          bookTitle: (sv.bookTitle as string) ?? '',
          sectionTitle: (sv.sectionTitle as string) ?? '',
          pageNumber: (sv.page as number) ?? 0,
          bookId: localBookId,
          reviewCount: (sv.reviewCount as number) ?? 0,
          lastReviewedAt: sv.lastReviewedAt ? new Date(sv.lastReviewedAt as string).getTime() : null,
          createdAt: sv.createdAt ? new Date(sv.createdAt as string).getTime() : Date.now(),
          updatedAt: new Date(sv.updatedAt as string).getTime(),
        } as VocabEntry).catch((err: { name?: string }) => {
          if (err?.name !== 'ConstraintError') throw err
          console.warn('Skipped duplicate vocab entry during sync apply:', sv.id, err)
        })
      } else {
        const serverUpdated = new Date(sv.updatedAt as string).getTime()
        if (serverUpdated > local.updatedAt) {
          // Server row is authoritatively newer (gated above), so content fields
          // are last-write-wins — same rationale as the sections merge (KAN-240).
          // Previously only reviewCount/lastReviewedAt were merged, so any content
          // edited on another device (translation, and especially the AI
          // `explanation` KAN-258 pushes) was silently dropped on pull (KAN-264).
          // Map the same fields the INSERT branch above populates. reviewCount
          // stays monotonic via Math.max; bookId is left as the already-remapped
          // local value (the remoteToLocal skip caveat is handled above).
          await db.vocabulary.update(sv.id as string, {
            word: (sv.word as string) || local.word,
            pronunciation: (sv.pronunciation as string) ?? local.pronunciation,
            translation: (sv.translation as string) ?? local.translation,
            targetLanguage: (sv.targetLanguage as string) ?? local.targetLanguage,
            contextSentence: (sv.contextSentence as string) ?? local.contextSentence,
            explanation: (sv.explanation as string) ?? local.explanation,
            bookTitle: (sv.bookTitle as string) ?? local.bookTitle,
            sectionTitle: (sv.sectionTitle as string) ?? local.sectionTitle,
            pageNumber: (sv.page as number) ?? local.pageNumber,
            reviewCount: Math.max(local.reviewCount ?? 0, (sv.reviewCount as number) ?? 0),
            lastReviewedAt: sv.lastReviewedAt ? new Date(sv.lastReviewedAt as string).getTime() : local.lastReviewedAt,
            updatedAt: serverUpdated,
          })
        }
      }
    }

    // Settings — a single blob with no per-id, so it gets its own try/catch:
    // a malformed server row must not abort the entity merges above (which is
    // also why this runs last). Writes localStorage only, no reload — see
    // SettingsService.applyServerSettings for the conflict rule (KAN-288).
    try {
      if (new SettingsService().applyServerSettings(serverChanges.settings)) {
        this.log('sync:settings-pull', 'applied settings from cloud')
      }
    } catch (err) {
      console.warn('[sync] could not apply settings from server', err)
    }
  }
}

export const syncService = new SyncService()
