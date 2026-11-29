import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

// KAN-401: the library's onProcessingComplete and Sync Now called sync(), which
// resolves 'skipped' while another sync is in flight. The in-flight sync took its
// snapshot before the job finished, so the card stayed on 'Complete!' until reload.

// Mirrors the real sync() / syncAfterInFlight() contract (covered in sync-service.test.ts):
// sync() skips while a sync is in flight; syncAfterInFlight() waits it out and then runs.
const fakeSync = {
  inFlight: null as Promise<unknown> | null,
  realRuns: 0,
  forcedFull: false,
  forcedFullAtRun: [] as boolean[],
  async sync() {
    if (this.inFlight) return { status: 'skipped', reason: 'in-progress' }
    this.realRuns++
    this.forcedFullAtRun.push(this.forcedFull)
    this.forcedFull = false
    return { status: 'complete' }
  },
  async syncAfterInFlight() {
    while (this.inFlight) await this.inFlight
    return this.sync()
  },
  forceFullSyncNext() { this.forcedFull = true },
  getLastSyncedAt: () => null,
}

vi.mock('@/lib/services/sync-service', () => ({ syncService: fakeSync }))

const refresh = vi.fn()
vi.mock('@/hooks/use-books', () => ({
  useBooks: () => ({ books: [], loading: false, error: null, refresh }),
}))
vi.mock('next-auth/react', () => ({ useSession: () => ({ status: 'authenticated' }) }))
const toastError = vi.fn()
vi.mock('sonner', () => ({ toast: { error: (...args: unknown[]) => toastError(...args), success: vi.fn(), info: vi.fn() } }))
vi.mock('@/hooks/use-sync-status', () => ({ useSyncStatus: () => ({ isSyncing: false, progress: null }) }))
vi.mock('@/components/library/upload-dialog', () => ({ UploadDialog: () => null }))
vi.mock('@/components/auth/user-menu', () => ({ UserMenu: () => null }))
vi.mock('@/components/library/delete-confirm-dialog', () => ({ DeleteConfirmDialog: () => null }))
vi.mock('@/components/library/library-grid', () => ({
  LibraryGrid: ({ onProcessingComplete }: { onProcessingComplete?: () => void }) => (
    <button onClick={() => onProcessingComplete?.()}>fire-processing-complete</button>
  ),
}))

import HomePage from '../page'

function holdInFlightSync() {
  let release!: () => void
  fakeSync.inFlight = new Promise<void>(r => { release = r }).then(() => { fakeSync.inFlight = null })
  return () => release()
}

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)) })

describe('Library page — syncs triggered during an in-flight sync still run (KAN-401)', () => {
  // The handlers `await import()` the sync service; warm the module cache so the
  // first test's import resolves inside flush() like the later tests' do.
  beforeAll(async () => { await import('@/lib/services/sync-service') })

  beforeEach(() => {
    fakeSync.inFlight = null
    fakeSync.realRuns = 0
    fakeSync.forcedFull = false
    fakeSync.forcedFullAtRun = []
    refresh.mockReset()
    toastError.mockReset()
  })

  it('onProcessingComplete runs a full sync after the in-flight one settles, then refreshes', async () => {
    render(<HomePage />)
    const release = holdInFlightSync()

    fireEvent.click(await screen.findByText('fire-processing-complete'))
    await flush()
    expect(fakeSync.realRuns).toBe(0)
    expect(refresh).not.toHaveBeenCalled()

    release()
    await flush()
    expect(fakeSync.realRuns).toBe(1)
    expect(fakeSync.forcedFullAtRun).toEqual([true])
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('Sync Now pressed during an in-flight sync runs a real sync once it settles', async () => {
    render(<HomePage />)
    const release = holdInFlightSync()

    fireEvent.click(await screen.findByRole('button', { name: /sync now/i }))
    await flush()
    expect(fakeSync.realRuns).toBe(0)

    release()
    await flush()
    expect(fakeSync.realRuns).toBe(1)
    // A completed sync already dispatched nibble:sync-complete, which refreshes
    // the grid silently — Sync Now must not re-read it a second time (KAN-420).
    expect(refresh).not.toHaveBeenCalled()
  })

  it('Sync Now still re-reads the library, silently, when the sync did not complete', async () => {
    const spy = vi.spyOn(fakeSync, 'sync').mockResolvedValueOnce({ status: 'failed', reason: 'offline' })
    try {
      render(<HomePage />)
      fireEvent.click(await screen.findByRole('button', { name: /sync now/i }))
      await flush()
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(refresh).toHaveBeenCalledWith({ silent: true })
    } finally {
      spy.mockRestore()
    }
  })

  it('control: with nothing in flight, onProcessingComplete syncs immediately', async () => {
    render(<HomePage />)
    fireEvent.click(await screen.findByText('fire-processing-complete'))
    await flush()
    expect(fakeSync.realRuns).toBe(1)
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

// KAN-428: a no-token skip emits no sync status, so Sync Now used to stop its
// spinner with no feedback at all.
describe('Library page — Sync Now explains a sync that could not run (KAN-428)', () => {
  beforeAll(async () => { await import('@/lib/services/sync-service') })

  beforeEach(() => {
    fakeSync.inFlight = null
    refresh.mockReset()
    toastError.mockReset()
  })

  async function clickSyncNowWith(result: unknown) {
    const spy = vi.spyOn(fakeSync, 'sync').mockResolvedValueOnce(result as never)
    try {
      render(<HomePage />)
      fireEvent.click(await screen.findByRole('button', { name: /sync now/i }))
      await flush()
    } finally {
      spy.mockRestore()
    }
  }

  it('signed out / expired session: error toast with a Sign in action', async () => {
    await clickSyncNowWith({ status: 'skipped', reason: 'no-token' })
    expect(toastError).toHaveBeenCalledTimes(1)
    const [title, opts] = toastError.mock.calls[0]
    expect(title).toBe('Sync did not run')
    expect(opts.description).toMatch(/signed out or your session expired/)
    expect(opts.action.label).toBe('Sign in')
    expect(refresh).toHaveBeenCalledWith({ silent: true })
  })

  it('offline: error toast with the offline wording and no Sign in action', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    try {
      await clickSyncNowWith({ status: 'skipped', reason: 'no-token' })
    } finally {
      onLine.mockRestore()
    }
    expect(toastError).toHaveBeenCalledTimes(1)
    const [, opts] = toastError.mock.calls[0]
    expect(opts.description).toMatch(/offline/)
    expect(opts.action).toBeUndefined()
  })

  it('control: complete, partial, failed and in-progress skips add no toast here', async () => {
    for (const result of [
      { status: 'complete' },
      { status: 'partial', reason: 'x' },
      { status: 'failed', reason: 'x' },
      { status: 'skipped', reason: 'in-progress' },
    ]) {
      await clickSyncNowWith(result)
      cleanup()
    }
    expect(toastError).not.toHaveBeenCalled()
  })
})
