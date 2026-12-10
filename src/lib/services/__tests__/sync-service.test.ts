import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { syncService } from '../sync-service'
import { db } from '@/lib/db/database'
import type { VocabEntry } from '@/lib/db/models'

// A failed sync arms a backoff retry (KAN-402). Drop it after every test so a
// leftover timer can't fire a real sync() into a later test's fetch mock.
afterEach(() => {
  const s = syncService as unknown as {
    debounceTimer: ReturnType<typeof setTimeout> | null
    firstDirtyAt: number | null
    consecutiveFailures: number
  }
  if (s.debounceTimer) clearTimeout(s.debounceTimer)
  s.debounceTimer = null
  s.firstDirtyAt = null
  s.consecutiveFailures = 0
})

// Regression coverage for KAN-187: downloadFromCloud() must never wipe local
// IDB before the cloud payload has been received and validated, otherwise a
// transient network failure destroys the user's library.

type FetchMock = 'reject' | { status: number; body?: unknown }

function installFetchMock(syncImpl: FetchMock) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
    if (url === '/api/auth/token') {
      return new Response(JSON.stringify({ token: 'fake.jwt.token' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/sync')) {
      if (syncImpl === 'reject') throw new Error('network down')
      return new Response(
        syncImpl.body === undefined ? '' : JSON.stringify(syncImpl.body),
        { status: syncImpl.status, headers: { 'content-type': 'application/json' } },
      )
    }
    throw new Error('Unexpected fetch in test: ' + url)
  }) as typeof fetch
}

describe('syncService.downloadFromCloud()', () => {
  const realFetch = globalThis.fetch

  beforeEach(async () => {
    await db.delete()
    await db.open()
    const now = Date.now()
    await db.books.add({
      id: 'local-book-1',
      title: 'Local Book',
      author: '',
      totalPages: 10,
      format: 'pdf',
      pdfBlob: new Blob(['x']),
      coverImage: null,
      structureSource: 'native',
      processingStatus: 'complete',
      createdAt: now,
      updatedAt: now,
      lastReadAt: null,
      lastAccessedSectionId: null,
      lastAccessedScrollProgress: null,
      lastAccessedWordIndex: null,
      completedAt: null,
      remoteId: 'remote-book-1',
      catalogId: 'cat-1',
    } as Parameters<typeof db.books.add>[0])
    await db.chapters.add({
      id: 'ch-1',
      bookId: 'local-book-1',
      title: 'Ch 1',
      order: 0,
      startPage: 1,
      endPage: 10,
      updatedAt: now,
    } as Parameters<typeof db.chapters.add>[0])
    await db.sections.add({
      id: 'sec-1',
      chapterId: 'ch-1',
      bookId: 'local-book-1',
      title: 'Sec 1',
      order: 0,
      startPage: 1,
      endPage: 5,
      isRead: false,
      readAt: null,
      lastPageViewed: null,
      scrollProgress: 0,
      updatedAt: now,
      extractedText: null,
      richContent: null,
    } as Parameters<typeof db.sections.add>[0])
    await db.vocabulary.add({
      id: 'v-1',
      word: 'hello',
      pronunciation: '',
      translation: '',
      targetLanguage: '',
      contextSentence: '',
      explanation: null,
      bookTitle: '',
      sectionTitle: '',
      pageNumber: 0,
      bookId: 'local-book-1',
      reviewCount: 0,
      lastReviewedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Parameters<typeof db.vocabulary.add>[0])
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    // Reset the singleton's token cache so each test re-fetches the fake JWT.
    ;(syncService as unknown as { token: string | null; tokenExp: number }).token = null
    ;(syncService as unknown as { token: string | null; tokenExp: number }).tokenExp = 0
  })

  it('preserves local data when /sync fetch rejects', async () => {
    installFetchMock('reject')
    await expect(syncService.downloadFromCloud()).rejects.toThrow()
    expect(await db.books.count()).toBe(1)
    expect(await db.chapters.count()).toBe(1)
    expect(await db.sections.count()).toBe(1)
    expect(await db.vocabulary.count()).toBe(1)
  })

  it('preserves local data on non-2xx response', async () => {
    installFetchMock({ status: 500, body: { error: 'oops' } })
    await expect(syncService.downloadFromCloud()).rejects.toThrow(/Sync failed: 500/)
    expect(await db.books.count()).toBe(1)
    expect(await db.chapters.count()).toBe(1)
    expect(await db.sections.count()).toBe(1)
    expect(await db.vocabulary.count()).toBe(1)
  })

  it('preserves local data on a malformed sync payload', async () => {
    installFetchMock({ status: 200, body: { syncedAt: new Date().toISOString() } })
    await expect(syncService.downloadFromCloud()).rejects.toThrow(/malformed/)
    expect(await db.books.count()).toBe(1)
    expect(await db.chapters.count()).toBe(1)
    expect(await db.sections.count()).toBe(1)
    expect(await db.vocabulary.count()).toBe(1)
  })

  it('replaces local tables with the cloud payload on success', async () => {
    const syncedAt = new Date().toISOString()
    installFetchMock({
      status: 200,
      body: {
        syncedAt,
        serverChanges: {
          books: [],
          chapters: [],
          sections: [],
          vocabulary: [
            {
              id: 'cloud-v-1',
              word: 'cloud',
              bookId: null,
              updatedAt: syncedAt,
              createdAt: syncedAt,
            },
          ],
        },
        failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
      },
    })
    const result = await syncService.downloadFromCloud()
    expect(result.booksDownloaded).toBe(0)
    expect(await db.books.count()).toBe(0)
    expect(await db.chapters.count()).toBe(0)
    expect(await db.sections.count()).toBe(0)
    expect(await db.vocabulary.count()).toBe(1)
    const v = await db.vocabulary.get('cloud-v-1')
    expect(v?.word).toBe('cloud')
  })
})

// Regression coverage for KAN-245: syncNow() must not silently drop an entity
// when a sync is already in flight. sync() early-returns while isSyncing, so an
// immediate syncNow() would no-op AND leave no debounce armed to retry — the
// vocab add is stranded until an unrelated markDirty() or a page reload.
// syncNow() must now self-reschedule via the debounce when isSyncing is true.
describe('syncService.syncNow() — safety net when a sync is already in flight', () => {
  type Internals = {
    isSyncing: boolean
    debounceTimer: ReturnType<typeof setTimeout> | null
  }
  const internals = () => syncService as unknown as Internals

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    // Clear any timer the test armed, reset the singleton flags, restore clock.
    const s = internals()
    if (s.debounceTimer) clearTimeout(s.debounceTimer)
    s.debounceTimer = null
    s.isSyncing = false
    vi.useRealTimers()
  })

  it('arms the debounce (instead of a doomed immediate sync) when isSyncing is true', () => {
    const s = internals()
    s.isSyncing = true
    s.debounceTimer = null

    const syncSpy = vi.spyOn(syncService, 'sync').mockResolvedValue({ status: 'complete' })
    syncService.syncNow()

    // No immediate sync attempt (it would just log 'already syncing' and drop the entity)...
    expect(syncSpy).not.toHaveBeenCalled()
    // ...but a debounce timer IS armed as the safety net.
    expect(s.debounceTimer).not.toBeNull()

    // Once the current sync ends and the debounce fires, sync() runs and pushes the entity.
    s.isSyncing = false
    vi.runOnlyPendingTimers()
    expect(syncSpy).toHaveBeenCalledTimes(1)

    syncSpy.mockRestore()
  })

  it('pushes immediately (no debounce) when no sync is in flight', () => {
    const s = internals()
    s.isSyncing = false
    s.debounceTimer = null

    const syncSpy = vi.spyOn(syncService, 'sync').mockResolvedValue({ status: 'complete' })
    syncService.syncNow()

    // Common case unchanged: immediate push, no redundant debounce armed.
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(s.debounceTimer).toBeNull()

    syncSpy.mockRestore()
  })
})

// Regression coverage for KAN-227: downloadFromCloud() must NOT advance
// LAST_SYNCED_KEY when any book download or vocab insert failed — otherwise
// the failed entities (all with updatedAt < syncedAt) become invisible to
// future incremental syncs.
const LAST_SYNCED_KEY = 'nibble_lastSyncedAt'

describe('syncService.downloadFromCloud() — watermark guard on partial failure', () => {
  const realFetch = globalThis.fetch
  const PRIOR_WATERMARK = '2026-01-01T00:00:00.000Z'

  function installMixedFetchMock(opts: {
    syncBody: unknown
    /** When set, /books/<id>/download returns this HTTP status. Otherwise rejects. */
    downloadStatus?: number
  }) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url === '/api/auth/token') {
        return new Response(JSON.stringify({ token: 'fake.jwt.token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/sync')) {
        return new Response(JSON.stringify(opts.syncBody), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/books/') && url.endsWith('/summary')) {
        // Force format=pdf so the bootstrap tries to download the blob.
        return new Response(JSON.stringify({ catalog: { format: 'pdf', title: 'T', author: 'A' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/books/') && url.endsWith('/download')) {
        // 404 is non-transient → downloadPdfWithRetry rethrows without retrying.
        return new Response('not found', { status: opts.downloadStatus ?? 404 })
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
  }

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await db.delete()
    await db.open()
    localStorage.setItem(LAST_SYNCED_KEY, PRIOR_WATERMARK)
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    localStorage.removeItem(LAST_SYNCED_KEY)
    ;(syncService as unknown as { token: string | null; tokenExp: number }).token = null
    ;(syncService as unknown as { token: string | null; tokenExp: number }).tokenExp = 0
  })

  it('stalls LAST_SYNCED_KEY when a book download fails', async () => {
    const syncedAt = '2026-06-19T10:00:00.000Z'
    installMixedFetchMock({
      syncBody: {
        syncedAt,
        serverChanges: {
          books: [{ id: 'remote-book-1', customTitle: 'Broken Book', totalPages: 5 }],
          chapters: [],
          sections: [],
          vocabulary: [],
        },
        failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
      },
    })
    const result = await syncService.downloadFromCloud()
    expect(result.booksDownloaded).toBe(0)
    expect(localStorage.getItem(LAST_SYNCED_KEY)).toBe(PRIOR_WATERMARK)
  })

  it('stalls LAST_SYNCED_KEY when a vocab insert fails (duplicate-id collision in payload)', async () => {
    const syncedAt = '2026-06-19T10:00:00.000Z'
    installMixedFetchMock({
      syncBody: {
        syncedAt,
        serverChanges: {
          books: [],
          chapters: [],
          sections: [],
          // Two entries with the same id — the second .add() raises ConstraintError.
          vocabulary: [
            { id: 'dup', word: 'a', bookId: null, updatedAt: syncedAt, createdAt: syncedAt },
            { id: 'dup', word: 'b', bookId: null, updatedAt: syncedAt, createdAt: syncedAt },
          ],
        },
        failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
      },
    })
    await syncService.downloadFromCloud()
    expect(await db.vocabulary.count()).toBe(1)
    expect(localStorage.getItem(LAST_SYNCED_KEY)).toBe(PRIOR_WATERMARK)
  })

  it('advances LAST_SYNCED_KEY on a fully successful bootstrap', async () => {
    const syncedAt = '2026-06-19T10:00:00.000Z'
    installMixedFetchMock({
      syncBody: {
        syncedAt,
        serverChanges: {
          books: [],
          chapters: [],
          sections: [],
          vocabulary: [{ id: 'v-ok', word: 'ok', bookId: null, updatedAt: syncedAt, createdAt: syncedAt }],
        },
        failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
      },
    })
    await syncService.downloadFromCloud()
    expect(localStorage.getItem(LAST_SYNCED_KEY)).toBe(syncedAt)
  })
})

// Regression coverage for KAN-213: applyServerChanges() must swallow Dexie
// ConstraintError on .add() so a concurrent writer racing the get()/add()
// window doesn't abort the whole sync, leaving LAST_SYNCED_KEY stuck in a
// permanent replay loop. We simulate the race by stubbing the precheck get()
// to return undefined while the real row is already present in the table.
describe('syncService.applyServerChanges() — duplicate-id tolerance', () => {
  type ApplyArgs = [
    {
      books?: Record<string, unknown>[]
      chapters?: Record<string, unknown>[]
      sections?: Record<string, unknown>[]
      vocabulary?: Record<string, unknown>[]
    },
    Map<string, string>,
  ]
  const callApply = (args: ApplyArgs) =>
    (
      syncService as unknown as {
        applyServerChanges: (...a: ApplyArgs) => Promise<void>
      }
    ).applyServerChanges(...args)

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await db.delete()
    await db.open()
    const now = Date.now()
    await db.books.add({
      id: 'local-book-1',
      title: 'Book',
      author: '',
      totalPages: 10,
      format: 'pdf',
      pdfBlob: new Blob(['x']),
      coverImage: null,
      structureSource: 'native',
      processingStatus: 'complete',
      createdAt: now,
      updatedAt: now,
      lastReadAt: null,
      lastAccessedSectionId: null,
      lastAccessedScrollProgress: null,
      lastAccessedWordIndex: null,
      completedAt: null,
      remoteId: 'remote-book-1',
      catalogId: 'cat-1',
    } as Parameters<typeof db.books.add>[0])
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('chapter add: ConstraintError on duplicate id resolves and leaves the row count unchanged', async () => {
    const now = Date.now()
    await db.chapters.add({
      id: 'ch-dup',
      bookId: 'local-book-1',
      title: 'Existing',
      order: 0,
      startPage: 1,
      endPage: 10,
      updatedAt: now,
    } as Parameters<typeof db.chapters.add>[0])
    // Force the precheck miss to drive the .add() branch even though the row exists.
    vi.spyOn(db.chapters, 'get').mockResolvedValue(undefined)

    await expect(
      callApply([
        {
          chapters: [
            {
              id: 'ch-dup',
              bookId: 'remote-book-1',
              title: 'From Server',
              sortOrder: 0,
              startPage: 1,
              endPage: 10,
              updatedAt: new Date().toISOString(),
            },
          ],
        },
        new Map([['local-book-1', 'remote-book-1']]),
      ]),
    ).resolves.toBeUndefined()
    expect(await db.chapters.count()).toBe(1)
  })

  it('section add: ConstraintError on duplicate id resolves and leaves the row count unchanged', async () => {
    const now = Date.now()
    await db.chapters.add({
      id: 'ch-1',
      bookId: 'local-book-1',
      title: 'Ch',
      order: 0,
      startPage: 1,
      endPage: 10,
      updatedAt: now,
    } as Parameters<typeof db.chapters.add>[0])
    await db.sections.add({
      id: 'sec-dup',
      chapterId: 'ch-1',
      bookId: 'local-book-1',
      title: 'Existing',
      order: 0,
      startPage: 1,
      endPage: 5,
      isRead: false,
      readAt: null,
      lastPageViewed: null,
      scrollProgress: 0,
      extractedText: null,
      richContent: null,
      updatedAt: now,
    } as Parameters<typeof db.sections.add>[0])
    vi.spyOn(db.sections, 'get').mockResolvedValue(undefined)

    await expect(
      callApply([
        {
          sections: [
            {
              id: 'sec-dup',
              chapterId: 'ch-1',
              bookId: 'remote-book-1',
              title: 'From Server',
              sortOrder: 0,
              startPage: 1,
              endPage: 5,
              isRead: false,
              readAt: null,
              lastPageViewed: null,
              scrollProgress: 0,
              extractedText: null,
              richContent: null,
              updatedAt: new Date().toISOString(),
            },
          ],
        },
        new Map([['local-book-1', 'remote-book-1']]),
      ]),
    ).resolves.toBeUndefined()
    expect(await db.sections.count()).toBe(1)
  })

  it('vocabulary add: ConstraintError on duplicate id resolves and leaves the row count unchanged', async () => {
    const now = Date.now()
    await db.vocabulary.add({
      id: 'v-dup',
      word: 'existing',
      pronunciation: '',
      translation: '',
      targetLanguage: '',
      contextSentence: '',
      explanation: null,
      bookTitle: '',
      sectionTitle: '',
      pageNumber: 0,
      bookId: 'local-book-1',
      reviewCount: 0,
      lastReviewedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Parameters<typeof db.vocabulary.add>[0])
    vi.spyOn(db.vocabulary, 'get').mockResolvedValue(undefined)

    await expect(
      callApply([
        {
          vocabulary: [
            {
              id: 'v-dup',
              word: 'fromServer',
              bookId: 'remote-book-1',
              updatedAt: new Date().toISOString(),
              createdAt: new Date().toISOString(),
            },
          ],
        },
        new Map([['local-book-1', 'remote-book-1']]),
      ]),
    ).resolves.toBeUndefined()
    expect(await db.vocabulary.count()).toBe(1)
  })

  // Regression coverage for KAN-214: the vocab loop in applyServerChanges must
  // honour the deletedAt tombstone the server returns for soft-deleted rows,
  // mirroring the chapter/section branches. Without this, a vocab deletion on
  // Device A silently fails to propagate to Device B until a full bootstrap.
  it('vocabulary tombstone: deletedAt removes the matching local row and leaves siblings untouched', async () => {
    const now = Date.now()
    await db.vocabulary.bulkAdd([
      {
        id: 'v-to-delete',
        word: 'goodbye',
        pronunciation: '',
        translation: '',
        targetLanguage: '',
        contextSentence: '',
        explanation: null,
        bookTitle: '',
        sectionTitle: '',
        pageNumber: 0,
        bookId: 'local-book-1',
        reviewCount: 0,
        lastReviewedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'v-sibling',
        word: 'hello',
        pronunciation: '',
        translation: '',
        targetLanguage: '',
        contextSentence: '',
        explanation: null,
        bookTitle: '',
        sectionTitle: '',
        pageNumber: 0,
        bookId: 'local-book-1',
        reviewCount: 0,
        lastReviewedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    ] as Parameters<typeof db.vocabulary.bulkAdd>[0])

    await callApply([
      {
        vocabulary: [
          {
            id: 'v-to-delete',
            word: 'goodbye',
            bookId: 'remote-book-1',
            updatedAt: new Date().toISOString(),
            createdAt: new Date(now).toISOString(),
            deletedAt: new Date().toISOString(),
          },
        ],
      },
      new Map([['local-book-1', 'remote-book-1']]),
    ])

    expect(await db.vocabulary.get('v-to-delete')).toBeUndefined()
    expect(await db.vocabulary.get('v-sibling')).toBeDefined()
  })

  // Regression coverage for KAN-264: the vocab UPDATE branch is gated on
  // serverUpdated > local.updatedAt, so an authoritatively newer server row must
  // merge its content fields (explanation, translation, etc.) — not just
  // reviewCount/lastReviewedAt. Previously every content edit made on another
  // device (e.g. an AI explanation) was silently dropped on pull.
  it('vocab merge: a newer server row lands its content fields (explanation/translation), not just review metadata', async () => {
    const past = Date.now() - 10_000
    await db.vocabulary.add({
      id: 'v-content',
      word: 'palabra',
      pronunciation: '',
      translation: '',
      targetLanguage: '',
      contextSentence: '',
      explanation: null,
      bookTitle: '',
      sectionTitle: '',
      pageNumber: 0,
      bookId: 'local-book-1',
      reviewCount: 2,
      lastReviewedAt: null,
      createdAt: past,
      updatedAt: past,
    } as Parameters<typeof db.vocabulary.add>[0])

    await callApply([
      {
        vocabulary: [
          {
            id: 'v-content',
            word: 'palabra',
            pronunciation: 'pa-LA-bra',
            translation: 'word',
            targetLanguage: 'en',
            contextSentence: 'una palabra nueva',
            explanation: 'Spanish for "word".',
            bookTitle: 'Mi Libro',
            sectionTitle: 'Capitulo 1',
            page: 42,
            bookId: 'remote-book-1',
            reviewCount: 1,
            lastReviewedAt: null,
            createdAt: new Date(past).toISOString(),
            // Newer than the local `past` timestamp → server wins.
            updatedAt: new Date().toISOString(),
          },
        ],
      },
      new Map([['local-book-1', 'remote-book-1']]),
    ])

    const merged = await db.vocabulary.get('v-content')
    expect(merged?.explanation).toBe('Spanish for "word".')
    expect(merged?.translation).toBe('word')
    expect(merged?.pronunciation).toBe('pa-LA-bra')
    expect(merged?.contextSentence).toBe('una palabra nueva')
    expect(merged?.targetLanguage).toBe('en')
    expect(merged?.bookTitle).toBe('Mi Libro')
    expect(merged?.sectionTitle).toBe('Capitulo 1')
    expect(merged?.pageNumber).toBe(42)
    // reviewCount stays monotonic (Math.max), not overwritten by the lower server value.
    expect(merged?.reviewCount).toBe(2)
  })

  it('vocab merge: a NOT-newer server row leaves local content untouched', async () => {
    const now = Date.now()
    await db.vocabulary.add({
      id: 'v-stale',
      word: 'palabra',
      pronunciation: 'local-pron',
      translation: 'local-translation',
      targetLanguage: 'en',
      contextSentence: 'local context',
      explanation: 'local explanation',
      bookTitle: 'Local Book',
      sectionTitle: 'Local Section',
      pageNumber: 7,
      bookId: 'local-book-1',
      reviewCount: 3,
      lastReviewedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Parameters<typeof db.vocabulary.add>[0])

    await callApply([
      {
        vocabulary: [
          {
            id: 'v-stale',
            word: 'palabra',
            translation: 'server-translation',
            explanation: 'server explanation',
            bookId: 'remote-book-1',
            reviewCount: 1,
            createdAt: new Date(now).toISOString(),
            // Older than local → server must NOT win.
            updatedAt: new Date(now - 5_000).toISOString(),
          },
        ],
      },
      new Map([['local-book-1', 'remote-book-1']]),
    ])

    const untouched = await db.vocabulary.get('v-stale')
    expect(untouched?.translation).toBe('local-translation')
    expect(untouched?.explanation).toBe('local explanation')
    expect(untouched?.updatedAt).toBe(now)
  })

  it('chapter add: non-ConstraintError still propagates so genuine corruption is not masked', async () => {
    vi.spyOn(db.chapters, 'get').mockResolvedValue(undefined)
    const fatal = Object.assign(new Error('disk full'), { name: 'QuotaExceededError' })
    vi.spyOn(db.chapters, 'add').mockRejectedValue(fatal)

    await expect(
      callApply([
        {
          chapters: [
            {
              id: 'ch-x',
              bookId: 'remote-book-1',
              title: 't',
              sortOrder: 0,
              startPage: 1,
              endPage: 10,
              updatedAt: new Date().toISOString(),
            },
          ],
        },
        new Map([['local-book-1', 'remote-book-1']]),
      ]),
    ).rejects.toBe(fatal)
  })

  // Regression coverage for KAN-240: the section-update merge is gated on
  // serverUpdated > local.updatedAt, so read-state must be last-write-wins.
  // A prior `isRead: server || local` OR meant a newer isRead:false could never
  // win (false||true=true), stranding "Mark as Unread" across devices.
  it('section merge: a newer server isRead:false overrides local isRead:true and clears readAt', async () => {
    const past = Date.now() - 10_000
    await db.chapters.add({
      id: 'ch-unread',
      bookId: 'local-book-1',
      title: 'Ch',
      order: 0,
      startPage: 1,
      endPage: 10,
      updatedAt: past,
    } as Parameters<typeof db.chapters.add>[0])
    await db.sections.add({
      id: 'sec-unread',
      chapterId: 'ch-unread',
      bookId: 'local-book-1',
      title: 'Section',
      order: 0,
      startPage: 1,
      endPage: 5,
      isRead: true,
      readAt: past,
      lastPageViewed: 3,
      scrollProgress: 100,
      extractedText: null,
      richContent: null,
      updatedAt: past,
    } as Parameters<typeof db.sections.add>[0])

    await callApply([
      {
        sections: [
          {
            id: 'sec-unread',
            chapterId: 'ch-unread',
            bookId: 'remote-book-1',
            title: 'Section',
            sortOrder: 0,
            startPage: 1,
            endPage: 5,
            isRead: false,
            readAt: null,
            lastPageViewed: 3,
            scrollProgress: 1,
            extractedText: null,
            richContent: null,
            // Newer than the local `past` timestamp → server wins.
            updatedAt: new Date().toISOString(),
          },
        ],
      },
      new Map([['local-book-1', 'remote-book-1']]),
    ])

    const merged = await db.sections.get('sec-unread')
    expect(merged?.isRead).toBe(false)
    expect(merged?.readAt).toBeNull()
  })

  // KAN-439: scrollProgress is the last position, so a newer server row's value
  // replaces the local one in both directions — including the lower value this
  // device pushed after scrolling back up, which Math.max raised straight back.
  it('section merge: a newer server scrollProgress replaces local, lower or higher', async () => {
    const past = Date.now() - 10_000
    await db.chapters.add({
      id: 'ch-scroll', bookId: 'local-book-1', title: 'Ch', order: 0, startPage: 1, endPage: 10, updatedAt: past,
    } as Parameters<typeof db.chapters.add>[0])
    const localSection = (id: string, scrollProgress: number) => ({
      id, chapterId: 'ch-scroll', bookId: 'local-book-1', title: 'Section', order: 0, startPage: 1, endPage: 5,
      isRead: false, readAt: null, lastPageViewed: null, scrollProgress, extractedText: null, richContent: null,
      updatedAt: past,
    } as Parameters<typeof db.sections.add>[0])
    await db.sections.add(localSection('sec-lower', 80))
    await db.sections.add(localSection('sec-higher', 10))
    await db.sections.add(localSection('sec-stale', 10))
    const serverRow = (id: string, scrollProgress: number, updatedAt: number) => ({
      id, chapterId: 'ch-scroll', bookId: 'remote-book-1', title: 'Section', sortOrder: 0, startPage: 1, endPage: 5,
      isRead: false, readAt: null, lastPageViewed: null, scrollProgress, extractedText: null, richContent: null,
      updatedAt: new Date(updatedAt).toISOString(),
    })

    await callApply([
      {
        sections: [
          serverRow('sec-lower', 0.1, Date.now()),
          serverRow('sec-higher', 0.8, Date.now()),
          // Older than the local row: the local position stands.
          serverRow('sec-stale', 0.8, past - 1000),
        ],
      },
      new Map([['local-book-1', 'remote-book-1']]),
    ])

    expect((await db.sections.get('sec-lower'))?.scrollProgress).toBe(10)
    expect((await db.sections.get('sec-higher'))?.scrollProgress).toBe(80)
    expect((await db.sections.get('sec-stale'))?.scrollProgress).toBe(10)
  })
})

// Regression coverage for KAN-263: the cloud-book download chain must honour the
// AbortSignal from sync()'s abortController so a destroy()/sign-out mid-pull
// cancels in-flight downloads instead of running to completion and writing a
// book into IndexedDB after the local sync state was cleared.
describe('sync download chain — AbortSignal propagation (KAN-263)', () => {
  const realFetch = globalThis.fetch

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await db.delete()
    await db.open()
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    ;(syncService as unknown as { token: string | null; tokenExp: number }).token = null
    ;(syncService as unknown as { token: string | null; tokenExp: number }).tokenExp = 0
    vi.restoreAllMocks()
  })

  it('downloadPdfWithRetry rejects with AbortError and issues no fetch when the signal is already aborted', async () => {
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    const ac = new AbortController()
    ac.abort()

    await expect(
      (syncService as unknown as {
        downloadPdfWithRetry: (id: string, signal?: AbortSignal) => Promise<Blob>
      }).downloadPdfWithRetry('remote-book-1', ac.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
    // Aborted before any work — not even the /download (or token) fetch is issued.
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('createLocalBookFromServer writes no book to IDB when the sync is destroyed mid-download', async () => {
    // The controller aborts as the /summary fetch is issued (simulating destroy()
    // firing during the pull). fetch honours the aborted signal like the real API.
    const ac = new AbortController()
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url === '/api/auth/token') {
        return new Response(JSON.stringify({ token: 'fake.jwt.token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      // Destroy fires now; a signal-honouring fetch throws AbortError.
      ac.abort()
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch

    const sb = { id: 'remote-book-1', customTitle: 'Racing Book', totalPages: 5 }
    await expect(
      (syncService as unknown as {
        createLocalBookFromServer: (
          sb: Record<string, unknown>,
          serverChanges: unknown,
          token: string,
          signal?: AbortSignal,
        ) => Promise<string>
      }).createLocalBookFromServer(sb, { chapters: [], sections: [] }, 'fake.jwt.token', ac.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
    // The book (and its structure) must NOT have landed in IndexedDB.
    expect(await db.books.count()).toBe(0)
    expect(await db.chapters.count()).toBe(0)
    expect(await db.sections.count()).toBe(0)
  })

  it('an undefined signal (downloadFromCloud path) leaves the download chain uncancellable — behavior unchanged', async () => {
    // Sanity guard for the optional-param contract: no signal => no aborted check
    // ever short-circuits, so a normal download proceeds and writes the book.
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url === '/api/auth/token') {
        return new Response(JSON.stringify({ token: 'fake.jwt.token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/summary')) {
        // format=epub so no blob download is attempted (keeps the test PDF-free).
        return new Response(JSON.stringify({ catalog: { format: 'epub', title: 'T', author: 'A' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch

    const sb = { id: 'remote-book-1', customTitle: 'Normal Book', totalPages: 5 }
    await (syncService as unknown as {
      createLocalBookFromServer: (
        sb: Record<string, unknown>,
        serverChanges: unknown,
        token: string,
        signal?: AbortSignal,
      ) => Promise<string>
    }).createLocalBookFromServer(sb, { chapters: [], sections: [] }, 'fake.jwt.token' /* no signal */)

    expect(await db.books.count()).toBe(1)
  })

  // Regression coverage for KAN-323: the download path let the SHARED catalog title
  // win unconditionally (`title = summary.catalog?.title || title`), so a fresh device
  // or Settings > Download from cloud silently discarded the user's own rename. That
  // was masked only because renaming also rewrote the catalog — which it no longer does.
  it('createLocalBookFromServer prefers the user customTitle over the shared catalog title', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url === '/api/auth/token') {
        return new Response(JSON.stringify({ token: 'fake.jwt.token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/summary')) {
        // format=epub so no blob download is attempted (keeps the test PDF-free).
        return new Response(
          JSON.stringify({ catalog: { format: 'epub', title: 'Shared Catalog Title', author: 'A' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch

    const call = (sb: Record<string, unknown>) =>
      (syncService as unknown as {
        createLocalBookFromServer: (
          sb: Record<string, unknown>,
          serverChanges: unknown,
          token: string,
          signal?: AbortSignal,
        ) => Promise<string>
      }).createLocalBookFromServer(sb, { chapters: [], sections: [] }, 'fake.jwt.token')

    const renamedId = await call({ id: 'remote-book-1', customTitle: 'My Private Rename', totalPages: 5 })
    expect((await db.books.get(renamedId))?.title).toBe('My Private Rename')
    // author still comes from the catalog — there is no per-user author column.
    expect((await db.books.get(renamedId))?.author).toBe('A')

    // Control arm: with no customTitle the catalog title is still the fallback.
    const neverRenamedId = await call({ id: 'remote-book-2', customTitle: null, totalPages: 5 })
    expect((await db.books.get(neverRenamedId))?.title).toBe('Shared Catalog Title')
  })
})

// Regression coverage for KAN-283: VocabService.delete() used to fire-and-forget
// DELETE /vocabulary/:id — an expired session returned early and every other
// failure was a console.warn. Because the backend delete is a SOFT delete, a
// dropped call left the server row ACTIVE, so the next download-from-cloud (or
// an incremental pull) re-added the word the user had deleted. Failed deletes
// must now be parked and retried until the backend settles them.
describe('vocab delete durability — pending-delete queue (KAN-283)', () => {
  const PENDING_KEY = 'nibble_pendingVocabDeletes'
  const realFetch = globalThis.fetch

  /**
   * Records every DELETE /vocabulary/:id issued and replies with `deleteStatus`.
   *
   * `syncBody` is a factory rather than a literal so the /sync response can
   * reflect the deletes that have actually landed — the real backend soft-delete
   * means a settled id comes back carrying `deletedAt`. That statefulness is
   * what makes the ordering assertion meaningful: if the drain did not run
   * before the pull, the row would still be active and would resurrect.
   */
  function installVocabFetchMock(opts: {
    deleteStatus: number | 'reject'
    tokenStatus?: number
    syncBody?: (settled: Set<string>) => unknown
  }) {
    const deleteCalls: string[] = []
    const settled = new Set<string>()
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url === '/api/auth/token') {
        const status = opts.tokenStatus ?? 200
        return new Response(status === 200 ? JSON.stringify({ token: 'fake.jwt.token' }) : '', {
          status,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (init?.method === 'DELETE' && url.includes('/vocabulary/')) {
        const id = url.split('/vocabulary/')[1]
        deleteCalls.push(id)
        if (opts.deleteStatus === 'reject') throw new Error('offline')
        if (opts.deleteStatus >= 200 && opts.deleteStatus < 300) settled.add(id)
        return new Response('', { status: opts.deleteStatus })
      }
      if (url.endsWith('/sync')) {
        return new Response(JSON.stringify(opts.syncBody?.(settled) ?? {}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
    return deleteCalls
  }

  const addLocalVocab = async (id: string) =>
    db.vocabulary.add({
      id,
      word: 'doomed',
      pronunciation: '',
      translation: 't',
      targetLanguage: 'es',
      contextSentence: 's',
      explanation: null,
      bookTitle: '',
      sectionTitle: '',
      pageNumber: 1,
      bookId: undefined,
      reviewCount: 0,
      lastReviewedAt: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as Parameters<typeof db.vocabulary.add>[0])

  const pending = (): string[] => JSON.parse(localStorage.getItem(PENDING_KEY) || '[]')

  beforeEach(async () => {
    await db.delete()
    await db.open()
    localStorage.clear()
    ;(syncService as unknown as { token: string | null; tokenExp: number }).token = null
    ;(syncService as unknown as { token: string | null; tokenExp: number }).tokenExp = 0
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    localStorage.clear()
    vi.restoreAllMocks()
    ;(syncService as unknown as { token: string | null; tokenExp: number }).token = null
    ;(syncService as unknown as { token: string | null; tokenExp: number }).tokenExp = 0
  })

  it('parks the id when the backend DELETE fails, and still drops the local row', async () => {
    const { VocabService } = await import('../vocab-service')
    await addLocalVocab('v-fail')
    const calls = installVocabFetchMock({ deleteStatus: 500 })

    await new VocabService().delete('v-fail')

    expect(calls).toEqual(['v-fail'])
    // Local delete is unconditional — the user wants it gone here.
    expect(await db.vocabulary.get('v-fail')).toBeUndefined()
    // ...but the server side is NOT settled, so it must be queued for retry.
    expect(pending()).toEqual(['v-fail'])
  })

  it('parks the id when the session is expired — the old silent early-return is gone', async () => {
    const { VocabService } = await import('../vocab-service')
    await addLocalVocab('v-noauth')
    const calls = installVocabFetchMock({ deleteStatus: 200, tokenStatus: 401 })

    await new VocabService().delete('v-noauth')

    // Previously the method returned at `if (!tokenRes.ok) return` and the
    // backend was NEVER contacted, with nothing recorded to retry.
    expect(calls).toEqual([])
    expect(pending()).toEqual(['v-noauth'])
  })

  it('parks the id when the network throws (offline)', async () => {
    const { VocabService } = await import('../vocab-service')
    await addLocalVocab('v-offline')
    installVocabFetchMock({ deleteStatus: 'reject' })

    await expect(new VocabService().delete('v-offline')).resolves.toBeUndefined()

    expect(pending()).toEqual(['v-offline'])
  })

  it('queues nothing when the DELETE succeeds', async () => {
    const { VocabService } = await import('../vocab-service')
    await addLocalVocab('v-ok')
    const calls = installVocabFetchMock({ deleteStatus: 200 })

    await new VocabService().delete('v-ok')

    expect(calls).toEqual(['v-ok'])
    expect(localStorage.getItem(PENDING_KEY)).toBeNull()
  })

  it('treats 404 as settled — the row is already gone (or not ours)', async () => {
    const { VocabService } = await import('../vocab-service')
    await addLocalVocab('v-404')
    installVocabFetchMock({ deleteStatus: 404 })

    await new VocabService().delete('v-404')

    expect(localStorage.getItem(PENDING_KEY)).toBeNull()
  })

  it('downloadFromCloud() re-issues the parked DELETE and does not resurrect the word', async () => {
    localStorage.setItem(PENDING_KEY, JSON.stringify(['v-parked']))
    const syncedAt = new Date().toISOString()
    // Until the DELETE lands the server reports the row as ACTIVE — that is the
    // resurrection payload. Once it lands the row carries deletedAt instead.
    const calls = installVocabFetchMock({
      deleteStatus: 200,
      syncBody: (settled) => ({
        syncedAt,
        serverChanges: {
          books: [],
          chapters: [],
          sections: [],
          vocabulary: [
            {
              id: 'v-parked',
              word: 'doomed',
              updatedAt: syncedAt,
              createdAt: syncedAt,
              deletedAt: settled.has('v-parked') ? syncedAt : null,
            },
          ],
        },
        failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
      }),
    })

    await syncService.downloadFromCloud()

    // The drain ran BEFORE the pull, so the pull already saw the tombstone...
    expect(calls).toEqual(['v-parked'])
    expect(localStorage.getItem(PENDING_KEY)).toBeNull()
    // ...and the word did not come back.
    expect(await db.vocabulary.get('v-parked')).toBeUndefined()
  })

  it('downloadFromCloud() still withholds the word when the retry fails again', async () => {
    localStorage.setItem(PENDING_KEY, JSON.stringify(['v-parked']))
    const syncedAt = new Date().toISOString()
    installVocabFetchMock({
      deleteStatus: 500,
      // Retry fails, so the server row is never tombstoned and stays active.
      syncBody: () => ({
        syncedAt,
        serverChanges: {
          books: [],
          chapters: [],
          sections: [],
          vocabulary: [{ id: 'v-parked', word: 'doomed', updatedAt: syncedAt, createdAt: syncedAt }],
        },
        failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
      }),
    })

    await syncService.downloadFromCloud()

    // Delete is still unsettled, so it stays queued and the row is held out of
    // the bootstrap rather than reappearing mid-retry.
    expect(pending()).toEqual(['v-parked'])
    expect(await db.vocabulary.get('v-parked')).toBeUndefined()
  })

  it('applyServerChanges() skips re-adding a vocab row whose delete is still pending', async () => {
    localStorage.setItem(PENDING_KEY, JSON.stringify(['v-pending']))
    const now = new Date().toISOString()
    await (
      syncService as unknown as {
        applyServerChanges: (
          c: { vocabulary?: Record<string, unknown>[] },
          m: Map<string, string>,
        ) => Promise<void>
      }
    ).applyServerChanges(
      { vocabulary: [{ id: 'v-pending', word: 'doomed', updatedAt: now, createdAt: now }] },
      new Map(),
    )

    expect(await db.vocabulary.get('v-pending')).toBeUndefined()
  })

  it('keeps a delete that fails while the drain is awaiting the network (KAN-387)', async () => {
    localStorage.setItem(PENDING_KEY, JSON.stringify(['v-parked']))
    let releaseParked!: () => void
    const parkedHeld = new Promise<void>(resolve => { releaseParked = resolve })
    let parkedIssued!: () => void
    const parkedStarted = new Promise<void>(resolve => { parkedIssued = resolve })
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url === '/api/auth/token') {
        return new Response(JSON.stringify({ token: 'fake.jwt.token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (init?.method === 'DELETE' && url.endsWith('/vocabulary/v-parked')) {
        parkedIssued()
        await parkedHeld
        return new Response('', { status: 200 })
      }
      if (init?.method === 'DELETE' && url.endsWith('/vocabulary/v-new')) {
        return new Response('', { status: 500 })
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch

    const svc = syncService as unknown as {
      drainVocabDeletes: (token: string) => Promise<void>
    }
    const drain = svc.drainVocabDeletes('fake.jwt.token')
    await parkedStarted
    // The user deletes another word mid-drain and its DELETE fails.
    expect(await syncService.deleteVocabRemote('v-new')).toBe(false)
    expect(pending()).toEqual(['v-parked', 'v-new'])

    releaseParked()
    await drain

    // v-parked settled; v-new must still be queued for the next tick.
    expect(pending()).toEqual(['v-new'])
  })

  it('caps the queue so localStorage cannot grow without bound', () => {
    const svc = syncService as unknown as { writePendingVocabDeletes: (ids: string[]) => void }
    const ids = Array.from({ length: 250 }, (_, i) => `v-${i}`)
    svc.writePendingVocabDeletes(ids)

    const stored = pending()
    expect(stored).toHaveLength(200)
    // Oldest are dropped, newest retained.
    expect(stored[0]).toBe('v-50')
    expect(stored[199]).toBe('v-249')
  })
})

// Regression coverage for KAN-349: BookRepository.delete() drops the local rows
// first, so a DELETE /books/:id that failed left the server book active and the
// next init sync re-downloaded it as cloud-only. The remoteId is now parked and
// retried, and held out of every download path until it lands.
describe('book delete durability — pending-delete queue (KAN-349)', () => {
  const PENDING_KEY = 'nibble_pendingBookDeletes'
  const realFetch = globalThis.fetch
  type Internals = { hasInitSynced: boolean; isSyncing: boolean; token: string | null; tokenExp: number }
  const internals = () => syncService as unknown as Internals

  /** Records the order of DELETE /books/:id and /sync calls; `settled` ids come back tombstoned. */
  function installBookFetchMock(opts: {
    deleteStatus: number | 'reject'
    tokenStatus?: number
    syncBody?: (settled: Set<string>) => unknown
  }) {
    const calls: string[] = []
    const settled = new Set<string>()
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url === '/api/auth/token') {
        const status = opts.tokenStatus ?? 200
        return new Response(status === 200 ? JSON.stringify({ token: 'fake.jwt.token' }) : '', { status })
      }
      if (init?.method === 'DELETE' && url.includes('/books/')) {
        const id = url.split('/books/')[1]
        calls.push(`DELETE ${id}`)
        if (opts.deleteStatus === 'reject') throw new Error('offline')
        if (opts.deleteStatus >= 200 && opts.deleteStatus < 300) settled.add(id)
        return new Response('', { status: opts.deleteStatus })
      }
      if (url.endsWith('/sync')) {
        calls.push('SYNC')
        return new Response(JSON.stringify(opts.syncBody?.(settled) ?? {}), { status: 200 })
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
    return calls
  }

  const syncedAt = '2026-10-15T00:00:00.000Z'
  /** /sync payload where server book `rb-1` (plus one vocab row) is active until its DELETE lands. */
  const serverWithBook = (settled: Set<string>) => ({
    syncedAt,
    serverChanges: {
      books: [{ id: 'rb-1', catalogId: 'c-1', title: 'Doomed', updatedAt: syncedAt, deletedAt: settled.has('rb-1') ? syncedAt : null }],
      chapters: [],
      sections: [],
      vocabulary: [{ id: 'v-1', word: 'doomed', bookId: 'rb-1', updatedAt: syncedAt, createdAt: syncedAt, deletedAt: settled.has('rb-1') ? syncedAt : null }],
      settings: null,
    },
    failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
  })

  const addRemoteBook = async () => {
    const { BookRepository } = await import('@/lib/repositories/book-repository')
    const repo = new BookRepository()
    const book = await repo.create({ title: 'Doomed', author: 'A', totalPages: 1, pdfBlob: new Blob(['x']) })
    await db.books.update(book.id, { remoteId: 'rb-1' })
    return { repo, id: book.id }
  }

  const pending = (): string[] => JSON.parse(localStorage.getItem(PENDING_KEY) || '[]')

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await db.delete()
    await db.open()
    localStorage.clear()
    internals().token = null
    internals().tokenExp = 0
    internals().hasInitSynced = true
    internals().isSyncing = false
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    localStorage.clear()
    vi.restoreAllMocks()
    internals().token = null
    internals().tokenExp = 0
  })

  it('parks the remoteId when the backend DELETE fails, and still drops the local book', async () => {
    const { repo, id } = await addRemoteBook()
    const calls = installBookFetchMock({ deleteStatus: 500 })

    expect(await repo.delete(id)).toEqual({ backendSyncFailed: true })

    expect(calls).toEqual(['DELETE rb-1'])
    expect(await db.books.get(id)).toBeUndefined()
    expect(pending()).toEqual(['rb-1'])
  })

  it('parks the remoteId when the session is expired or the network throws', async () => {
    const { repo, id } = await addRemoteBook()
    const calls = installBookFetchMock({ deleteStatus: 200, tokenStatus: 401 })
    expect(await repo.delete(id)).toEqual({ backendSyncFailed: true })
    expect(calls).toEqual([])
    expect(pending()).toEqual(['rb-1'])

    localStorage.clear()
    const second = await addRemoteBook()
    installBookFetchMock({ deleteStatus: 'reject' })
    expect(await second.repo.delete(second.id)).toEqual({ backendSyncFailed: true })
    expect(pending()).toEqual(['rb-1'])
  })

  it('queues nothing on 2xx or 404', async () => {
    for (const status of [200, 404]) {
      const { repo, id } = await addRemoteBook()
      installBookFetchMock({ deleteStatus: status })
      expect(await repo.delete(id)).toEqual({ backendSyncFailed: false })
      expect(localStorage.getItem(PENDING_KEY)).toBeNull()
    }
  })

  it('init sync does not re-download a book whose delete is still pending', async () => {
    localStorage.setItem(PENDING_KEY, JSON.stringify(['rb-1']))
    internals().hasInitSynced = false
    const calls = installBookFetchMock({ deleteStatus: 500, syncBody: serverWithBook })

    await syncService.sync()

    // Retried before the pull, failed again, so it stays parked...
    expect(calls).toEqual(['DELETE rb-1', 'SYNC'])
    expect(pending()).toEqual(['rb-1'])
    // ...and the still-active server book is NOT treated as cloud-only.
    expect(await db.books.count()).toBe(0)
    expect(syncService.getSyncLog().some(l => l.includes('cloud-only: 0'))).toBe(true)
  })

  it('sync drains the parked delete before the pull and empties the queue', async () => {
    localStorage.setItem(PENDING_KEY, JSON.stringify(['rb-1']))
    internals().hasInitSynced = false
    const calls = installBookFetchMock({ deleteStatus: 200, syncBody: serverWithBook })

    await syncService.sync()

    expect(calls).toEqual(['DELETE rb-1', 'SYNC'])
    expect(localStorage.getItem(PENDING_KEY)).toBeNull()
    expect(await db.books.count()).toBe(0)
  })

  it('downloadFromCloud() withholds a still-pending book and its vocab', async () => {
    localStorage.setItem(PENDING_KEY, JSON.stringify(['rb-1']))
    installBookFetchMock({ deleteStatus: 500, syncBody: serverWithBook })

    expect(await syncService.downloadFromCloud()).toEqual({ booksDownloaded: 0 })

    expect(pending()).toEqual(['rb-1'])
    expect(await db.books.count()).toBe(0)
    expect(await db.vocabulary.get('v-1')).toBeUndefined()
  })
})

// Mirrors SYNC_MAX_WAIT_MS in sync-service.ts (not exported).
const SYNC_MAX_WAIT_MS_TEST = 120_000

// Regression coverage for KAN-298: markDirty() was a plain resetting debounce
// with no max-wait cap, so a reader who scrolls at least once every 30s re-armed
// it forever and sync() was never reached for the whole session. The oldest
// unpushed write must now have a hard ceiling (SYNC_MAX_WAIT_MS = 120s).
describe('syncService.markDirty() — max-wait cap under continuous activity (KAN-298)', () => {
  type Internals = {
    isSyncing: boolean
    debounceTimer: ReturnType<typeof setTimeout> | null
    firstDirtyAt: number | null
  }
  const internals = () => syncService as unknown as Internals

  beforeEach(() => {
    vi.useFakeTimers()
    const s = internals()
    s.isSyncing = false
    s.debounceTimer = null
    s.firstDirtyAt = null
  })

  afterEach(() => {
    const s = internals()
    if (s.debounceTimer) clearTimeout(s.debounceTimer)
    s.debounceTimer = null
    s.firstDirtyAt = null
    s.isSyncing = false
    vi.useRealTimers()
  })

  it('fires sync() within the cap when markDirty() is called every 5s for 3 minutes', () => {
    const syncSpy = vi.spyOn(syncService, 'sync').mockResolvedValue({ status: 'complete' })

    let firedBeforeCap = 0
    // 5s cadence — well inside the 30s debounce, which is what starved sync().
    for (let elapsed = 0; elapsed < 180_000; elapsed += 5_000) {
      syncService.markDirty()
      vi.advanceTimersByTime(5_000)
      if (elapsed + 5_000 <= 120_000) firedBeforeCap = syncSpy.mock.calls.length
    }

    // Pre-fix this was 0: every call cleared the previous timer, so 3 minutes of
    // continuous scrolling produced no sync at all.
    expect(firedBeforeCap).toBeGreaterThanOrEqual(1)
    expect(syncSpy.mock.calls.length).toBeGreaterThanOrEqual(1)

    // ...but the cap must not turn every write into a request: 3 minutes of
    // activity is a handful of pushes, not one per markDirty() (36 calls).
    expect(syncSpy.mock.calls.length).toBeLessThanOrEqual(4)

    syncSpy.mockRestore()
  })

  it('leaves the idle case untouched — one edit still syncs at 30s, not later', () => {
    const syncSpy = vi.spyOn(syncService, 'sync').mockResolvedValue({ status: 'complete' })

    syncService.markDirty()
    vi.advanceTimersByTime(29_999)
    expect(syncSpy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(syncSpy).toHaveBeenCalledTimes(1)

    syncSpy.mockRestore()
  })

  it('does not fire the cap while a sync is in flight — it arms the debounce instead', () => {
    const s = internals()
    const syncSpy = vi.spyOn(syncService, 'sync').mockResolvedValue({ status: 'complete' })

    // Open the dirty window, then push past the cap with a sync already running.
    syncService.markDirty()
    vi.advanceTimersByTime(SYNC_MAX_WAIT_MS_TEST + 10_000)
    syncSpy.mockClear()
    s.isSyncing = true
    if (s.debounceTimer) clearTimeout(s.debounceTimer)
    s.debounceTimer = null

    syncService.markDirty()

    // An immediate sync() would early-return on 'already syncing' and strand the
    // entity with nothing armed (the KAN-245 failure mode).
    expect(syncSpy).not.toHaveBeenCalled()
    expect(s.debounceTimer).not.toBeNull()

    s.isSyncing = false
    vi.runOnlyPendingTimers()
    expect(syncSpy).toHaveBeenCalledTimes(1)

    syncSpy.mockRestore()
  })

  it('restarts the window instead of retrying on every write when sync() never commits', () => {
    // sync() early-returns (e.g. no token) without clearing firstDirtyAt. If the
    // cap branch did not restart the window, every subsequent markDirty() would
    // re-attempt — a request per scroll tick for a logged-out user.
    const syncSpy = vi.spyOn(syncService, 'sync').mockResolvedValue({ status: 'complete' })

    syncService.markDirty()
    vi.advanceTimersByTime(SYNC_MAX_WAIT_MS_TEST)
    syncSpy.mockClear()           // ignore the debounce that fired en route
    syncService.markDirty()       // cap fires
    expect(syncSpy).toHaveBeenCalledTimes(1)

    // firstDirtyAt restarted, so the next few writes ride the debounce, not the cap.
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(500)
      syncService.markDirty()
    }
    expect(syncSpy).toHaveBeenCalledTimes(1)

    syncSpy.mockRestore()
  })
})

// The local model has no null page — the download writes a server NULL
// start/end page as 0. The next init sync pushes every downloaded row straight
// back, and nibble-api's bounds pre-filter rejects a non-positive page, so the
// row landed in failedEntities, was re-queued, and failed again on every sync
// ("sync:partial: N entities failed"). The wire must carry the server's NULL back.
describe('sync push — page sentinel round-trips as the server NULL', () => {
  type Internals = {
    applyServerChanges: (
      c: { chapters?: Record<string, unknown>[]; sections?: Record<string, unknown>[] },
      m: Map<string, string>,
    ) => Promise<void>
    chapterToSync: (ch: unknown, m: Map<string, string>) => Record<string, unknown>
    sectionToSync: (sec: unknown, m: Map<string, string>) => Record<string, unknown>
  }
  const internals = () => syncService as unknown as Internals
  const bookMap = new Map([['local-book-1', 'remote-book-1']])
  const serverTime = new Date().toISOString()

  beforeEach(async () => {
    await db.delete()
    await db.open()
    const now = Date.now()
    await db.books.add({
      id: 'local-book-1',
      title: 'Book',
      author: '',
      totalPages: 0,
      format: 'epub',
      coverImage: null,
      structureSource: 'native',
      processingStatus: 'complete',
      createdAt: now,
      updatedAt: now,
      lastReadAt: null,
      lastAccessedSectionId: null,
      lastAccessedScrollProgress: null,
      lastAccessedWordIndex: null,
      completedAt: null,
      remoteId: 'remote-book-1',
      catalogId: 'cat-1',
    } as Parameters<typeof db.books.add>[0])
  })

  it('pushes a chapter and section the server sent with NULL pages back as NULL, not 0', async () => {
    await internals().applyServerChanges(
      {
        chapters: [{ id: 'ch-null', bookId: 'remote-book-1', title: 'C', sortOrder: 0, startPage: null, endPage: null, updatedAt: serverTime }],
        sections: [{
          id: 'sec-null', bookId: 'remote-book-1', chapterId: 'ch-null', title: 'S', sortOrder: 1,
          startPage: null, endPage: null, extractedText: null, isRead: true, scrollProgress: 0.4, updatedAt: serverTime,
        }],
      },
      new Map([['local-book-1', 'remote-book-1']]),
    )

    const ch = internals().chapterToSync(await db.chapters.get('ch-null'), bookMap)
    const sec = internals().sectionToSync(await db.sections.get('sec-null'), bookMap)

    expect(ch).toMatchObject({ startPage: null, endPage: null })
    expect(sec).toMatchObject({ startPage: null, endPage: null, isRead: true })
  })

  it('still pushes real page numbers unchanged', async () => {
    await internals().applyServerChanges(
      {
        chapters: [{ id: 'ch-real', bookId: 'remote-book-1', title: 'C', sortOrder: 0, startPage: 1, endPage: 12, updatedAt: serverTime }],
        sections: [{ id: 'sec-real', bookId: 'remote-book-1', chapterId: 'ch-real', title: 'S', sortOrder: 1, startPage: 3, endPage: 7, updatedAt: serverTime }],
      },
      new Map([['local-book-1', 'remote-book-1']]),
    )

    expect(internals().chapterToSync(await db.chapters.get('ch-real'), bookMap)).toMatchObject({ startPage: 1, endPage: 12 })
    expect(internals().sectionToSync(await db.sections.get('sec-real'), bookMap)).toMatchObject({ startPage: 3, endPage: 7 })
  })

  // 0.57 * 100 === 56.99999999999999 in JS; the chapter list printed it raw.
  it('stores a pulled 0-1 scrollProgress as a whole percent on insert and merge', async () => {
    await internals().applyServerChanges(
      {
        chapters: [{ id: 'ch-sp', bookId: 'remote-book-1', title: 'C', sortOrder: 0, startPage: 1, endPage: 2, updatedAt: serverTime }],
        sections: [
          { id: 'sec-sp-57', bookId: 'remote-book-1', chapterId: 'ch-sp', title: 'S', sortOrder: 0, startPage: 1, endPage: 1, scrollProgress: 0.57, updatedAt: serverTime },
          { id: 'sec-sp-55', bookId: 'remote-book-1', chapterId: 'ch-sp', title: 'S', sortOrder: 1, startPage: 2, endPage: 2, scrollProgress: 0.1, updatedAt: serverTime },
        ],
      },
      new Map([['local-book-1', 'remote-book-1']]),
    )
    expect((await db.sections.get('sec-sp-57'))?.scrollProgress).toBe(57)

    const newer = new Date(Date.parse(serverTime) + 1000).toISOString()
    await internals().applyServerChanges(
      { sections: [{ id: 'sec-sp-55', bookId: 'remote-book-1', chapterId: 'ch-sp', title: 'S', sortOrder: 1, startPage: 2, endPage: 2, scrollProgress: 0.55, updatedAt: newer }] },
      new Map([['local-book-1', 'remote-book-1']]),
    )
    expect((await db.sections.get('sec-sp-55'))?.scrollProgress).toBe(55)
  })
})

// KAN-385: completedAt is local-only, so the pull must re-derive it when
// another device flips a section's read state.
describe('syncService.applyServerChanges() — book completion follows pulled read state', () => {
  type Internals = {
    applyServerChanges: (c: { sections?: Record<string, unknown>[] }, m: Map<string, string>) => Promise<void>
  }
  const apply = (sections: Record<string, unknown>[]) =>
    (syncService as unknown as Internals).applyServerChanges(
      { sections },
      new Map([['local-book-1', 'remote-book-1']]),
    )
  const t0 = Date.parse('2026-11-01T00:00:00.000Z')
  const later = new Date(t0 + 60_000).toISOString()
  const serverRow = (id: string, over: Record<string, unknown>) => ({
    id, bookId: 'remote-book-1', chapterId: 'ch-1', title: id, sortOrder: 0,
    startPage: 1, endPage: 1, scrollProgress: 0, updatedAt: later, ...over,
  })

  async function seed(completedAt: number | null, read: [boolean, boolean]) {
    await db.delete()
    await db.open()
    await db.books.add({
      id: 'local-book-1', title: 'Book', author: '', totalPages: 0, format: 'epub',
      coverImage: null, structureSource: 'native', processingStatus: 'complete',
      createdAt: t0, updatedAt: t0, lastReadAt: null, lastAccessedSectionId: null,
      lastAccessedScrollProgress: null, lastAccessedWordIndex: null,
      completedAt, remoteId: 'remote-book-1', catalogId: 'cat-1',
    } as Parameters<typeof db.books.add>[0])
    await db.sections.bulkAdd(read.map((isRead, i) => ({
      id: `sec-${i}`, chapterId: 'ch-1', bookId: 'local-book-1', title: `S${i}`, order: i,
      startPage: 1, endPage: 1, extractedText: null, richContent: null,
      isRead, readAt: isRead ? t0 : null, lastPageViewed: null, scrollProgress: 0, updatedAt: t0,
    })))
  }

  it('clears completedAt when a newer server row marks a section unread', async () => {
    await seed(t0, [true, true])
    await apply([serverRow('sec-1', { isRead: false, readAt: null })])

    const book = await db.books.get('local-book-1')
    expect(book?.completedAt).toBeNull()
    expect(book?.updatedAt).toBe(t0)
  })

  it('sets completedAt to the pulled readAt when the last unread section arrives read', async () => {
    await seed(null, [true, false])
    await apply([serverRow('sec-1', { isRead: true, readAt: later })])

    const book = await db.books.get('local-book-1')
    expect(book?.completedAt).toBe(Date.parse(later))
    expect(book?.updatedAt).toBe(t0)
  })

  it('sets completedAt when the pull inserts the remaining sections already read', async () => {
    await seed(null, [true, true])
    await db.sections.delete('sec-1')
    await db.books.update('local-book-1', { completedAt: null })
    await db.sections.update('sec-0', { isRead: false, readAt: null })
    await apply([
      serverRow('sec-0', { isRead: true, readAt: later }),
      serverRow('sec-new', { isRead: true, readAt: later }),
    ])

    expect((await db.books.get('local-book-1'))?.completedAt).toBe(Date.parse(later))
  })

  it('leaves completedAt alone when the pull changes only scroll progress', async () => {
    await seed(t0, [true, true])
    await apply([serverRow('sec-1', { isRead: true, readAt: new Date(t0).toISOString(), scrollProgress: 0.5 })])

    expect((await db.books.get('local-book-1'))?.completedAt).toBe(t0)
  })

  it('leaves completedAt alone when the server row is older than the local one', async () => {
    await seed(t0, [true, true])
    await apply([serverRow('sec-1', { isRead: false, readAt: null, updatedAt: new Date(t0 - 1000).toISOString() })])

    expect((await db.books.get('local-book-1'))?.completedAt).toBe(t0)
  })
})

// KAN-433: an EPUB upload's local row starts with no author, cover or page
// count; the pull has to fill them from the catalog once processing finishes.
describe('syncService.applyServerChanges() — EPUB upload picks up its catalog fields', () => {
  const realFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = realFetch })
  type Internals = {
    applyServerChanges: (
      c: { books?: Record<string, unknown>[] },
      m: Map<string, string>,
      token?: string,
    ) => Promise<void>
  }
  const t0 = Date.parse('2026-11-01T00:00:00.000Z')
  const later = new Date(t0 + 60_000).toISOString()
  const cover = 'data:image/jpeg;base64,AAAA'
  let summaryCalls = 0

  function mockSummary(status = 200) {
    summaryCalls = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/books/remote-book-1/summary')) {
        summaryCalls++
        return new Response(
          JSON.stringify({ book: {}, catalog: { title: 'Book', author: 'Beth Hensperger', coverUrl: cover, format: 'epub' } }),
          { status, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
  }

  async function seed(over: Record<string, unknown> = {}) {
    await db.delete()
    await db.open()
    await db.books.add({
      id: 'local-book-1', title: 'book_final(1)', author: '', totalPages: 0, format: 'epub',
      coverImage: null, structureSource: 'epub', processingStatus: 'processing',
      createdAt: t0, updatedAt: t0, lastReadAt: null, lastAccessedSectionId: null,
      lastAccessedScrollProgress: null, lastAccessedWordIndex: null,
      completedAt: null, remoteId: 'remote-book-1', catalogId: 'cat-1', ...over,
    } as Parameters<typeof db.books.add>[0])
  }

  const apply = (over: Record<string, unknown> = {}, token: string | undefined = 'tok') =>
    (syncService as unknown as Internals).applyServerChanges(
      { books: [{ id: 'remote-book-1', customTitle: 'book_final(1)', coverUrl: null, processingStatus: 'complete', structureSource: 'epub', totalPages: 24, updatedAt: later, ...over }] },
      new Map([['local-book-1', 'remote-book-1']]),
      token,
    )

  it('fills author, cover and page count when processing finishes', async () => {
    await seed()
    mockSummary()
    await apply()

    const book = await db.books.get('local-book-1')
    expect(book).toMatchObject({ author: 'Beth Hensperger', coverImage: cover, totalPages: 24, processingStatus: 'complete', title: 'book_final(1)' })
    // Same stamp the processing -> complete flip already wrote; the fill adds no bump.
    expect(book?.updatedAt).toBe(Date.parse(later))
  })

  it('heals an already-complete row on a pull where the server row is not newer, without bumping updatedAt', async () => {
    await seed({ processingStatus: 'complete', updatedAt: t0 + 120_000 })
    mockSummary()
    await apply()

    const book = await db.books.get('local-book-1')
    expect(book).toMatchObject({ author: 'Beth Hensperger', coverImage: cover, totalPages: 24 })
    expect(book?.updatedAt).toBe(t0 + 120_000)
  })

  it("keeps a cover and author the user already has", async () => {
    await seed({ author: 'Me', coverImage: 'data:image/png;base64,USER' })
    mockSummary()
    await apply()

    const book = await db.books.get('local-book-1')
    expect(book).toMatchObject({ author: 'Me', coverImage: 'data:image/png;base64,USER', totalPages: 24 })
  })

  it('does not fetch the summary for a row that already has its page count, a PDF, or a book still processing', async () => {
    mockSummary()
    await seed({ totalPages: 24, processingStatus: 'complete' })
    await apply()
    await seed({ format: 'pdf' })
    await apply()
    await seed()
    await apply({ processingStatus: 'processing' })
    expect(summaryCalls).toBe(0)
  })

  it('writes nothing when the summary fetch fails, so a later sync can retry', async () => {
    await seed({ processingStatus: 'complete', updatedAt: t0 + 120_000 })
    mockSummary(500)
    await apply()

    const book = await db.books.get('local-book-1')
    expect(book).toMatchObject({ author: '', coverImage: null, totalPages: 0, updatedAt: t0 + 120_000 })
    expect(summaryCalls).toBe(1)
  })
})

// KAN-386: the server sends no book completedAt, so a downloaded book has to
// derive it from the sections it arrives with or a finished book shows "100%".
describe('syncService download — book completion follows downloaded read state', () => {
  const realFetch = globalThis.fetch
  type Internals = {
    createLocalBookFromServer: (
      sb: Record<string, unknown>,
      c: { chapters?: Record<string, unknown>[]; sections?: Record<string, unknown>[] },
      token: string,
    ) => Promise<string>
  }
  const t0 = Date.parse('2026-11-01T00:00:00.000Z')
  const iso = (ms: number) => new Date(ms).toISOString()
  const serverBook = { id: 'remote-dl', catalogId: 'cat-dl', updatedAt: iso(t0) }
  const serverSection = (i: number, readAt: number | null) => ({
    id: `dl-sec-${i}`, bookId: 'remote-dl', chapterId: 'dl-ch', title: `S${i}`, sortOrder: i,
    startPage: 1, endPage: 1, scrollProgress: 0, updatedAt: iso(t0),
    isRead: readAt !== null, readAt: readAt === null ? null : iso(readAt),
  })
  const download = (sections: Record<string, unknown>[]) =>
    (syncService as unknown as Internals).createLocalBookFromServer(
      serverBook,
      { chapters: [{ id: 'dl-ch', bookId: 'remote-dl', title: 'C', sortOrder: 0, updatedAt: iso(t0) }], sections },
      'fake.jwt.token',
    ).then(id => db.books.get(id))

  beforeEach(async () => {
    await db.delete()
    await db.open()
    globalThis.fetch = vi.fn(async () => new Response(
      JSON.stringify({ catalog: { format: 'epub', title: 'Cloud Book', author: '' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  })
  afterEach(() => { globalThis.fetch = realFetch })

  it('sets completedAt to the latest readAt when every section arrives read', async () => {
    const book = await download([serverSection(0, t0 + 5_000), serverSection(1, t0 + 60_000)])
    expect(book?.completedAt).toBe(t0 + 60_000)
    expect(book?.updatedAt).toBe(t0)
  })

  it('leaves completedAt null when one section arrives unread', async () => {
    const book = await download([serverSection(0, t0 + 5_000), serverSection(1, null)])
    expect(book?.completedAt).toBeNull()
  })

  it('leaves completedAt null for a book with no sections', async () => {
    const book = await download([])
    expect(book?.completedAt).toBeNull()
  })
})

// KAN-377: /sync rejects a vocab contextSentence over 2000 chars, so a row
// saved uncapped re-queued and failed on every sync, never reaching the server.
describe('sync push — vocab contextSentence is capped to the server bound', () => {
  type Internals = { vocabToSync: (v: VocabEntry, m: Map<string, string>) => Record<string, unknown> }
  const vocabToSync = (v: VocabEntry) => (syncService as unknown as Internals).vocabToSync(v, new Map())
  const row = (contextSentence: string, word: string): VocabEntry => ({
    id: 'v-long', word, pronunciation: '', translation: 't', targetLanguage: 'en', contextSentence,
    explanation: null, bookTitle: '', sectionTitle: '', pageNumber: 0, reviewCount: 0,
    lastReviewedAt: null, createdAt: 0, updatedAt: 0,
  })

  it('serializes a stored 3,000-char context at <= 2000 chars, still holding the word', () => {
    const words = Array.from({ length: 300 }, (_, i) => `w${String(i).padStart(8, '0')}`)
    const out = vocabToSync(row(words.join(' '), words[200])).contextSentence as string
    expect(out.length).toBeLessThanOrEqual(2000)
    expect(out.split(' ')).toContain(words[200])
  })

  it('pushes a context within the bound unchanged', () => {
    expect(vocabToSync(row('El gato duerme.', 'gato')).contextSentence).toBe('El gato duerme.')
  })
})

describe('sync push — vocab book/section titles are capped to the server bound (KAN-445)', () => {
  type Internals = { vocabToSync: (v: VocabEntry, m: Map<string, string>) => Record<string, unknown> }
  const vocabToSync = (v: VocabEntry) => (syncService as unknown as Internals).vocabToSync(v, new Map())
  const row = (bookTitle: string, sectionTitle: string): VocabEntry => ({
    id: 'v-title', word: 'gato', pronunciation: '', translation: 't', targetLanguage: 'en', contextSentence: '',
    explanation: null, bookTitle, sectionTitle, pageNumber: 0, reviewCount: 0,
    lastReviewedAt: null, createdAt: 0, updatedAt: 0,
  })

  it('serializes a 600-char bookTitle and sectionTitle at 500', () => {
    const out = vocabToSync(row('B'.repeat(600), 'S'.repeat(600)))
    expect(out.bookTitle).toBe('B'.repeat(500))
    expect(out.sectionTitle).toBe('S'.repeat(500))
  })

  it('pushes titles within the bound unchanged', () => {
    expect(vocabToSync(row('Cien años', 'Uno'))).toMatchObject({ bookTitle: 'Cien años', sectionTitle: 'Uno' })
  })
})

// Every page load re-uploaded the entire library (prod: "sync:push: 13 books,
// 354 chapters, 1434 sections" on a reload with nothing edited). Two causes:
// the init sync reused its epoch PULL cursor as the PUSH dirty-window, and
// downloaded rows were stamped updatedAt = now, which also made them look like
// fresh local edits on the next incremental sync.
describe('sync push — only rows changed since the last push go up', () => {
  const realFetch = globalThis.fetch
  type Internals = { hasInitSynced: boolean; isSyncing: boolean; token: string | null; tokenExp: number }
  const internals = () => syncService as unknown as Internals
  const OLD = Date.parse('2026-09-16T15:41:45.000Z')
  const SERVER_ROW_TIME = '2026-04-01T09:17:51.000Z'

  let pushes: Array<{ lastSyncedAt: string; changes: { books: unknown[]; chapters: Array<{ id: string }>; sections: Array<{ id: string }> } }>
  // What the server holds. An epoch pull returns all of it (as the real server
  // does) — otherwise the init sync's hard-delete detection wipes the local book.
  let server: { books: Record<string, unknown>[]; chapters: Record<string, unknown>[]; sections: Record<string, unknown>[] }
  let syncedAt: string
  let duringRequest: (() => Promise<void>) | null
  let failBookIds: string[]

  function installFetch() {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url === '/api/auth/token') return json({ token: 'fake.jwt.token' })
      if (url.endsWith('/sync')) {
        const req = JSON.parse(init!.body as string)
        pushes.push(req)
        if (duringRequest) { const f = duringRequest; duringRequest = null; await f() }
        const all = req.lastSyncedAt === '1970-01-01T00:00:00.000Z'
        return json({
          syncedAt,
          serverChanges: { books: all ? server.books : [], chapters: all ? server.chapters : [], sections: all ? server.sections : [], vocabulary: [], settings: null },
          failedEntities: { books: failBookIds.splice(0), chapters: [], sections: [], vocabulary: [] },
        })
      }
      // EPUB → no blob download needed for the cloud-only book path.
      if (url.endsWith('/summary')) return json({ catalog: { format: 'epub', title: 'Cloud Book', author: '' } })
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
  }

  const reload = () => { internals().hasInitSynced = false; internals().isSyncing = false }

  async function seedSyncedLibrary() {
    server.books = [{ id: 'remote-book-1', customTitle: 'Book', catalogId: 'cat-1', updatedAt: SERVER_ROW_TIME }]
    await db.books.add({
      id: 'local-book-1', title: 'Book', author: '', totalPages: 10, format: 'epub', coverImage: null,
      structureSource: 'native', processingStatus: 'complete', createdAt: OLD, updatedAt: OLD,
      lastReadAt: null, lastAccessedSectionId: null, lastAccessedScrollProgress: null, lastAccessedWordIndex: null,
      completedAt: null, remoteId: 'remote-book-1', catalogId: 'cat-1',
    } as Parameters<typeof db.books.add>[0])
    await db.chapters.add({ id: 'ch-1', bookId: 'local-book-1', title: 'C', order: 0, startPage: 1, endPage: 5, updatedAt: OLD })
    for (let i = 0; i < 5; i++) {
      await db.sections.add({
        id: `sec-${i}`, chapterId: 'ch-1', bookId: 'local-book-1', title: `S${i}`, order: i, startPage: 1, endPage: 1,
        extractedText: 'text', isRead: false, readAt: null, lastPageViewed: null, scrollProgress: 0, updatedAt: OLD,
      } as Parameters<typeof db.sections.add>[0])
    }
  }

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await db.delete()
    await db.open()
    localStorage.clear()
    pushes = []
    server = { books: [], chapters: [], sections: [] }
    syncedAt = new Date().toISOString()
    duringRequest = null
    failBookIds = []
    internals().token = null
    internals().tokenExp = 0
    installFetch()
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    localStorage.clear()
    reload()
    vi.restoreAllMocks()
  })

  it('a page reload with nothing edited pushes nothing, but still pulls from epoch', async () => {
    await seedSyncedLibrary()
    syncedAt = '2026-09-16T15:51:48.000Z'
    reload()
    await syncService.sync() // first-ever sync on this device pushes the local library once
    reload()
    await syncService.sync() // page reload

    const second = pushes[1]
    expect(second.lastSyncedAt).toBe('1970-01-01T00:00:00.000Z')
    expect(second.changes).toMatchObject({ books: [], chapters: [], sections: [] })
  })

  it('pushes only the row edited since the last sync', async () => {
    await seedSyncedLibrary()
    reload()
    await syncService.sync()
    await db.sections.update('sec-3', { scrollProgress: 40, updatedAt: Date.now() + 1 })
    reload()
    await syncService.sync()

    expect(pushes[1].changes.sections.map((s) => s.id)).toEqual(['sec-3'])
    expect(pushes[1].changes.chapters).toEqual([])
  })

  it('does not push back a book it just downloaded from the cloud', async () => {
    reload()
    server = {
      books: [{ id: 'remote-cloud', customTitle: 'Cloud Book', totalPages: 3, catalogId: 'cat-9', updatedAt: SERVER_ROW_TIME }],
      chapters: [{ id: 'cloud-ch', bookId: 'remote-cloud', title: 'C', sortOrder: 0, startPage: 1, endPage: 3, updatedAt: SERVER_ROW_TIME }],
      sections: [{ id: 'cloud-sec', bookId: 'remote-cloud', chapterId: 'cloud-ch', title: 'S', sortOrder: 1, startPage: 1, endPage: 3, updatedAt: SERVER_ROW_TIME }],
    }
    await syncService.sync() // fresh device: downloads the book
    expect(await db.sections.get('cloud-sec')).toBeTruthy()

    await syncService.sync() // incremental
    reload()
    await syncService.sync() // page reload

    for (const p of pushes.slice(1)) {
      expect(p.changes).toMatchObject({ books: [], chapters: [], sections: [] })
    }
  })

  it('does not lose an edit made while a sync request is in flight', async () => {
    await seedSyncedLibrary()
    reload()
    await syncService.sync()
    // The server stamps syncedAt when it finishes, after this mid-flight edit.
    duringRequest = async () => { await db.sections.update('sec-1', { isRead: true, updatedAt: Date.now() }) }
    syncedAt = new Date(Date.now() + 60_000).toISOString()
    await syncService.sync()
    syncedAt = new Date(Date.now() + 120_000).toISOString()
    await syncService.sync()

    expect(pushes[2].changes.sections.map((s) => s.id)).toContain('sec-1')
  })

  it('forceUpload() still pushes the whole library', async () => {
    await seedSyncedLibrary()
    reload()
    await syncService.sync()
    await syncService.forceUpload()

    expect(pushes[1].changes.sections).toHaveLength(5)
    expect(pushes[1].changes.chapters).toHaveLength(1)
  })

  // KAN-342: forceUpload() used to reset the cursors and call sync(), which
  // no-op'd on 'already syncing'; the in-flight sync then wrote its own cursors
  // over the reset, so the full re-upload silently never happened.
  it('forceUpload() during an in-flight sync waits for it, then pushes the whole library', async () => {
    await seedSyncedLibrary()
    reload()
    await syncService.sync()
    let release!: () => void
    duringRequest = () => new Promise<void>((r) => { release = r })
    const background = syncService.sync()
    await vi.waitFor(() => expect(pushes).toHaveLength(2))

    const forced = syncService.forceUpload()
    await new Promise((r) => setTimeout(r, 5))
    expect(pushes).toHaveLength(2) // the forced push waits for the held one
    const releasedAt = Date.now()
    release()

    expect(await background).toEqual({ status: 'complete' })
    expect(await forced).toEqual({ status: 'complete' })
    expect(pushes).toHaveLength(3)
    expect(pushes[2].lastSyncedAt).toBe('1970-01-01T00:00:00.000Z')
    expect(pushes[2].changes.sections).toHaveLength(5)
    expect(pushes[2].changes.chapters).toHaveLength(1)
    // The cursor belongs to the forced push, which started after the release.
    expect(Number(localStorage.getItem('nibble_lastPushedAt'))).toBeGreaterThanOrEqual(releasedAt - 1)
  })

  // KAN-370: Download from Cloud wiped the library and re-created every book
  // while the init sync was still downloading its own cloud-only list, so the
  // books in the sync's later batches landed twice.
  it('downloadFromCloud() during an in-flight sync waits for it and leaves one row per remoteId', async () => {
    reload()
    server.books = [1, 2, 3, 4, 5].map((n) => ({ id: `remote-${n}`, customTitle: `Cloud ${n}`, catalogId: `cat-${n}`, updatedAt: SERVER_ROW_TIME }))
    const fetchImpl = globalThis.fetch
    let release!: () => void
    const held = new Promise<void>((r) => { release = r })
    let heldSummaries = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url.endsWith('/summary') && pushes.length === 1) { heldSummaries++; await held }
      return fetchImpl(input, init)
    }) as typeof fetch

    const background = syncService.sync()
    await vi.waitFor(() => expect(heldSummaries).toBe(3)) // first batch is mid-download
    const download = syncService.downloadFromCloud()
    await new Promise((r) => setTimeout(r, 5))
    expect(pushes).toHaveLength(1) // the download's fetch waits for the held sync
    release()

    expect(await background).toEqual({ status: 'complete' })
    expect(await download).toEqual({ booksDownloaded: 5 })
    const remoteIds = (await db.books.toArray()).map((b) => b.remoteId).sort()
    expect(remoteIds).toEqual(['remote-1', 'remote-2', 'remote-3', 'remote-4', 'remote-5'])
  })

  it('a sync() started while downloadFromCloud() runs is skipped instead of interleaving', async () => {
    reload()
    server.books = [{ id: 'remote-1', customTitle: 'Cloud 1', catalogId: 'cat-1', updatedAt: SERVER_ROW_TIME }]
    let release!: () => void
    duringRequest = () => new Promise<void>((r) => { release = r })
    const download = syncService.downloadFromCloud()
    await vi.waitFor(() => expect(pushes).toHaveLength(1))

    expect(await syncService.sync()).toEqual({ status: 'skipped', reason: 'in-progress' })
    release()
    expect(await download).toEqual({ booksDownloaded: 1 })
    expect(await syncService.sync()).toEqual({ status: 'complete' })
    expect(await db.books.count()).toBe(1)
  })

  it('a cloud-only book that already has a local row is not added again', async () => {
    reload()
    server.books = [{ id: 'remote-1', customTitle: 'Cloud 1', catalogId: 'cat-1', updatedAt: SERVER_ROW_TIME }]
    const create = (syncService as unknown as {
      createLocalBookFromServer: (sb: Record<string, unknown>, sc: object, token: string) => Promise<string>
    }).createLocalBookFromServer.bind(syncService)
    const first = await create(server.books[0], {}, 'fake.jwt.token')
    expect(await create(server.books[0], {}, 'fake.jwt.token')).toBe(first)
    expect(await db.books.count()).toBe(1)
  })

  // coverImage is usually a page-1 PNG data: URL rendered on this device (upload,
  // import, cloud download, "generate cover"). Pushing it put megabytes on every
  // book push, and once nibble-api applied book updates it would land in
  // books.cover_url — so the cover stays local and only the position goes up.
  it('pushes an edited book with its reading position and title, but not its rendered cover', async () => {
    await seedSyncedLibrary()
    reload()
    await syncService.sync()
    const readAt = Date.parse('2026-09-16T18:00:00.000Z')
    const editedAt = Date.now() + 1
    await db.books.update('local-book-1', {
      title: 'Renamed',
      titleUpdatedAt: editedAt,
      coverImage: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA',
      lastReadAt: readAt,
      lastAccessedSectionId: 'sec-2',
      lastAccessedScrollProgress: 42,
      lastAccessedWordIndex: 7,
      positionUpdatedAt: editedAt,
      updatedAt: editedAt,
    })
    reload()
    await syncService.sync()

    const books = pushes[1].changes.books as Record<string, unknown>[]
    expect(books).toHaveLength(1)
    expect(books[0]).toMatchObject({
      id: 'remote-book-1',
      customTitle: 'Renamed',
      lastReadAt: '2026-09-16T18:00:00.000Z',
      lastAccessedSectionId: 'sec-2',
      lastAccessedScrollProgress: 0.42,
      lastAccessedWordIndex: 7,
    })
    expect(books[0]).not.toHaveProperty('coverUrl')
  })

  // KAN-443: the server applies a newer book push to every field it carries, so a
  // device that is only reading must not send its stale title over a rename made
  // elsewhere, and a rename must not send a stale position over another device's.
  it('a reading-only book push leaves out the title', async () => {
    await seedSyncedLibrary()
    reload()
    await syncService.sync()
    const now = Date.now() + 1
    await db.books.update('local-book-1', {
      lastReadAt: now, lastAccessedSectionId: 'sec-2', lastAccessedScrollProgress: 30, lastAccessedWordIndex: 4,
      positionUpdatedAt: now, updatedAt: now,
    })
    reload()
    await syncService.sync()

    const books = pushes[1].changes.books as Record<string, unknown>[]
    expect(books).toHaveLength(1)
    expect(books[0]).not.toHaveProperty('customTitle')
    expect(books[0]).toMatchObject({ lastAccessedSectionId: 'sec-2', lastAccessedScrollProgress: 0.3, lastAccessedWordIndex: 4 })
  })

  it('a rename-only book push leaves out the reading position', async () => {
    await seedSyncedLibrary()
    await db.books.update('local-book-1', { lastReadAt: OLD, lastAccessedSectionId: 'sec-1', positionUpdatedAt: OLD })
    reload()
    await syncService.sync()
    const now = Date.now() + 1
    await db.books.update('local-book-1', { title: 'Renamed', titleUpdatedAt: now, updatedAt: now })
    reload()
    await syncService.sync()

    const books = pushes[1].changes.books as Record<string, unknown>[]
    expect(books).toHaveLength(1)
    expect(books[0]).toMatchObject({ id: 'remote-book-1', customTitle: 'Renamed' })
    for (const k of ['lastReadAt', 'lastAccessedSectionId', 'lastAccessedScrollProgress', 'lastAccessedWordIndex']) {
      expect(books[0]).not.toHaveProperty(k)
    }
  })

  it('a book push the server failed retries with the title it still owes', async () => {
    await seedSyncedLibrary()
    reload()
    await syncService.sync()
    const now = Date.now() + 1
    await db.books.update('local-book-1', { title: 'Renamed', titleUpdatedAt: now, updatedAt: now })
    failBookIds = ['remote-book-1']
    reload()
    await syncService.sync()
    reload()
    await syncService.sync()

    expect((pushes[1].changes.books as Record<string, unknown>[])[0]).toMatchObject({ customTitle: 'Renamed' })
    const retried = pushes[2].changes.books as Record<string, unknown>[]
    expect(retried).toHaveLength(1)
    expect(retried[0]).toMatchObject({ customTitle: 'Renamed' })
    expect(retried[0]).not.toHaveProperty('lastAccessedSectionId')
  })

  it('a device that kept reading still takes a rename made elsewhere', async () => {
    await seedSyncedLibrary()
    reload()
    await syncService.sync()
    // Read after the rename landed: local updatedAt is newer than the server row's.
    const now = Date.now() + 1
    await db.books.update('local-book-1', { lastAccessedSectionId: 'sec-2', positionUpdatedAt: now, updatedAt: now })
    server.books[0] = { ...server.books[0], customTitle: 'Renamed elsewhere' }
    reload()
    await syncService.sync()

    expect((pushes[1].changes.books as Record<string, unknown>[])[0]).not.toHaveProperty('customTitle')
    const local = await db.books.get('local-book-1')
    expect(local).toMatchObject({ title: 'Renamed elsewhere', lastAccessedSectionId: 'sec-2', updatedAt: now })
  })

  it('a rename this device has not pushed yet is not overwritten by the server title', async () => {
    await seedSyncedLibrary()
    reload()
    await syncService.sync()
    const now = Date.now() + 1
    await db.books.update('local-book-1', { title: 'Mine', titleUpdatedAt: now, updatedAt: now })
    server.books[0] = { ...server.books[0], customTitle: 'Renamed elsewhere' }
    failBookIds = ['remote-book-1'] // the push did not land
    reload()
    await syncService.sync()

    expect((await db.books.get('local-book-1'))?.title).toBe('Mine')
  })

  // KAN-445: /sync rejects a customTitle over 500 chars with the whole row, position
  // included, and the client re-queued the same row on every sync.
  it('a title stored over the server bound is pushed capped, with its position', async () => {
    await seedSyncedLibrary()
    reload()
    await syncService.sync()
    const now = Date.now() + 1
    await db.books.update('local-book-1', {
      title: 'T'.repeat(600), titleUpdatedAt: now,
      lastAccessedSectionId: 'sec-2', positionUpdatedAt: now, updatedAt: now,
    })
    reload()
    await syncService.sync()

    const books = pushes[1].changes.books as Record<string, unknown>[]
    expect(books[0]).toMatchObject({ customTitle: 'T'.repeat(500), lastAccessedSectionId: 'sec-2' })
  })

  it('forceUpload() still sends every book field', async () => {
    await seedSyncedLibrary()
    reload()
    await syncService.sync()
    await syncService.forceUpload()

    const books = pushes[1].changes.books as Record<string, unknown>[]
    expect(books[0]).toMatchObject({ customTitle: 'Book', lastAccessedSectionId: null, lastAccessedScrollProgress: 0 })
  })
})

// KAN-342: sync() never rejects, so Settings > Cloud Sync could only ever show
// 'Sync complete.' — every skip and failure has to come back as a result.
describe('syncService.sync() — reports what actually happened', () => {
  const realFetch = globalThis.fetch
  type Internals = { hasInitSynced: boolean; isSyncing: boolean; token: string | null; tokenExp: number }
  const internals = () => syncService as unknown as Internals
  const okBody = {
    syncedAt: '2026-10-10T00:00:00.000Z',
    serverChanges: { books: [], chapters: [], sections: [], vocabulary: [], settings: null },
    failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
  }

  function install(opts: { token?: boolean; sync: FetchMock | (() => Promise<Response>) }) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url === '/api/auth/token') {
        return opts.token === false
          ? new Response('', { status: 401 })
          : new Response(JSON.stringify({ token: 'fake.jwt.token' }), { status: 200 })
      }
      if (url.endsWith('/sync')) {
        if (typeof opts.sync === 'function') return opts.sync()
        if (opts.sync === 'reject') throw new Error('network down')
        return new Response(JSON.stringify(opts.sync.body ?? {}), { status: opts.sync.status })
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
  }

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await db.delete()
    await db.open()
    localStorage.clear()
    internals().token = null
    internals().tokenExp = 0
    internals().hasInitSynced = true
    internals().isSyncing = false
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('complete when the push lands cleanly', async () => {
    install({ sync: { status: 200, body: okBody } })
    expect(await syncService.sync()).toEqual({ status: 'complete' })
  })

  it('failed on an HTTP 500', async () => {
    install({ sync: { status: 500 } })
    expect(await syncService.sync()).toEqual({ status: 'failed', reason: 'Sync request failed: HTTP 500' })
  })

  it('failed on a network error', async () => {
    install({ sync: 'reject' })
    expect(await syncService.sync()).toEqual({ status: 'failed', reason: 'network down' })
  })

  it('skipped with no-token when the session is gone', async () => {
    install({ token: false, sync: { status: 200, body: okBody } })
    expect(await syncService.sync()).toEqual({ status: 'skipped', reason: 'no-token' })
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([u]) => String(u).endsWith('/sync'))).toBe(false)
  })

  it('partial when the server rejects some entities', async () => {
    install({ sync: { status: 200, body: { ...okBody, failedEntities: { books: [], chapters: [], sections: ['s1', 's2'], vocabulary: [] } } } })
    expect(await syncService.sync()).toEqual({ status: 'partial', reason: '2 items will retry' })
  })

  it('skipped with in-progress while another sync is in flight — including its token fetch', async () => {
    let release!: () => void
    install({ sync: () => new Promise<Response>((r) => { release = () => r(new Response(JSON.stringify(okBody), { status: 200 })) }) })
    const first = syncService.sync()
    // Second call lands before the first has even resolved its token.
    expect(await syncService.sync()).toEqual({ status: 'skipped', reason: 'in-progress' })
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release()
    expect(await first).toEqual({ status: 'complete' })
  })

  it('syncAfterInFlight() runs a real sync once the in-flight one settles', async () => {
    let calls = 0
    let release!: () => void
    install({
      sync: () => {
        calls++
        if (calls === 1) return new Promise<Response>((r) => { release = () => r(new Response(JSON.stringify(okBody), { status: 200 })) })
        return Promise.resolve(new Response('', { status: 500 }))
      },
    })
    const first = syncService.sync()
    const second = syncService.syncAfterInFlight()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release()
    expect(await first).toEqual({ status: 'complete' })
    // Its own request went out — and its own failure is what it reports.
    expect(await second).toEqual({ status: 'failed', reason: 'Sync request failed: HTTP 500' })
    expect(calls).toBe(2)
  })
})

// KAN-322: /books/upload answers with two different error shapes. Its own early
// returns are { error: 'sentence' }, but anything THROWN reaches the client as
// nibble-api's error envelope, { error: { code, message, status } }. uploadBook
// read `.error` blindly, so every thrown upload error was stringified into
// "[object Object]" — hiding, among others, the 409 a cross-user processing
// collision now returns, whose entire job is to tell the user to retry shortly.
describe('syncService.uploadBook() — surfacing the server sentence (KAN-322)', () => {
  const realFetch = globalThis.fetch

  function installUploadMock(status: number, body: unknown) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url === '/api/auth/token') {
        return new Response(JSON.stringify({ token: 'fake.jwt.token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/books/upload')) {
        return new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
  }

  const upload = () => syncService.uploadBook(new Blob(['x']), 'Shared Textbook')

  afterEach(() => {
    globalThis.fetch = realFetch
    vi.restoreAllMocks()
  })

  it('unwraps the AppError envelope instead of throwing "[object Object]"', async () => {
    const message = 'This file is already being processed — it will finish shortly. Please try uploading it again in a few minutes.'
    installUploadMock(409, { error: { code: 'CONFLICT', message, status: 409 } })

    await expect(upload()).rejects.toThrow(message)
  })

  it('never lets an error object reach the user as [object Object]', async () => {
    installUploadMock(409, { error: { code: 'CONFLICT', message: 'Readable sentence', status: 409 } })

    await expect(upload()).rejects.not.toThrow(/\[object Object\]/)
  })

  it('still honours the route\'s own plain-string error shape', async () => {
    // The 413/400 early returns in routes/books.ts reply with a bare string.
    installUploadMock(413, { error: 'File size exceeds the 100MB limit' })

    await expect(upload()).rejects.toThrow('File size exceeds the 100MB limit')
  })

  it('falls back to the status code when the body carries no usable message', async () => {
    // A CDN/proxy error page, or an envelope with an empty message.
    installUploadMock(502, { error: { code: 'BAD_GATEWAY', message: '   ', status: 502 } })

    await expect(upload()).rejects.toThrow('Upload failed (502)')
  })
})

// KAN-436: uploadBook named every file part <title>.pdf. The backend only takes a
// ZIP as an EPUB when the part's name or MIME says so, and browsers hand .epub
// files an empty type on systems with no mapping — so those EPUBs carried
// neither signal and were refused as "Only PDF and EPUB files are allowed".
describe('syncService.uploadBook() — multipart file part (KAN-436)', () => {
  const realFetch = globalThis.fetch
  let sent: File | null

  beforeEach(() => {
    sent = null
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url === '/api/auth/token') return json({ token: 'fake.jwt.token' })
      if (url.endsWith('/books/upload')) {
        sent = (init?.body as FormData).get('file') as File
        return json({ book: { id: 'rb-1' }, catalogEntry: { id: 'cat-1' } })
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    vi.restoreAllMocks()
  })

  it('names an untyped .epub as an EPUB and types it application/epub+zip', async () => {
    await syncService.uploadBook(new File(['PK'], 'My Novel.epub', { type: '' }), 'My Novel', '', 0, 'full')

    expect(sent!.name).toBe('My Novel.epub')
    expect(sent!.type).toBe('application/epub+zip')
  })

  it('names a typed EPUB as an EPUB even when its file name has no extension', async () => {
    await syncService.uploadBook(new File(['PK'], 'download', { type: 'application/epub+zip' }), 'Book')

    expect(sent!.name).toBe('Book.epub')
    expect(sent!.type).toBe('application/epub+zip')
  })

  it('still sends a PDF as <title>.pdf', async () => {
    await syncService.uploadBook(new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' }), 'Scan')

    expect(sent!.name).toBe('Scan.pdf')
    expect(sent!.type).toBe('application/pdf')
  })

  it('treats a bare Blob as a PDF, as before', async () => {
    await syncService.uploadBook(new Blob(['%PDF-1.4']), 'Raw')

    expect(sent!.name).toBe('Raw.pdf')
  })
})

// Regression coverage for KAN-350: Download from Cloud stored vocab with the
// SERVER book id while the book got a fresh local id, so the push filter
// dropped the row forever and the book-delete cascade never matched it.
describe('vocab bookId after Download from Cloud (KAN-350)', () => {
  const realFetch = globalThis.fetch
  type Internals = { hasInitSynced: boolean; isSyncing: boolean; token: string | null; tokenExp: number }
  const internals = () => syncService as unknown as Internals
  const SERVER_TIME = '2026-10-01T00:00:00.000Z'

  type PushedVocab = { id: string; bookId: string | null; explanation: string | null; updatedAt: string }
  let pushes: Array<{ changes: { vocabulary: PushedVocab[] } }>

  const serverBook = { id: 'rb-1', customTitle: 'Cloud Book', catalogId: 'cat-1', updatedAt: SERVER_TIME, deletedAt: null }
  const serverVocab = {
    id: 'v-1', word: 'hola', bookId: 'rb-1', explanation: 'old', updatedAt: SERVER_TIME, createdAt: SERVER_TIME, deletedAt: null,
  }

  function installFetch(vocabulary: Record<string, unknown>[]) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url === '/api/auth/token') return json({ token: 'fake.jwt.token' })
      if (url.endsWith('/sync')) {
        const req = JSON.parse(init!.body as string)
        pushes.push(req)
        const all = req.lastSyncedAt === '1970-01-01T00:00:00.000Z'
        return json({
          syncedAt: new Date().toISOString(),
          serverChanges: { books: all ? [serverBook] : [], chapters: [], sections: [], vocabulary: all ? vocabulary : [], settings: null },
          failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
        })
      }
      if (url.endsWith('/summary')) return json({ catalog: { format: 'epub', title: 'Cloud Book', author: '' } })
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
  }

  const reload = () => { internals().hasInitSynced = false; internals().isSyncing = false }
  const lastPushedVocab = () => pushes[pushes.length - 1].changes.vocabulary

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await db.delete()
    await db.open()
    localStorage.clear()
    pushes = []
    internals().token = null
    internals().tokenExp = 0
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    localStorage.clear()
    reload()
    vi.restoreAllMocks()
  })

  it('stores the LOCAL book id, so a later edit is pushed with the server id', async () => {
    installFetch([serverVocab])
    await syncService.downloadFromCloud()

    const book = (await db.books.toArray())[0]
    expect(book.remoteId).toBe('rb-1')
    expect(book.id).not.toBe('rb-1')
    expect((await db.vocabulary.get('v-1'))?.bookId).toBe(book.id)

    await db.vocabulary.update('v-1', { explanation: 'edited', updatedAt: Date.now() + 1000 })
    reload()
    await syncService.sync()

    expect(lastPushedVocab()).toEqual([expect.objectContaining({ id: 'v-1', bookId: 'rb-1', explanation: 'edited' })])
    // ...and the delete cascade's query now finds it.
    expect(await db.vocabulary.where('bookId').equals(book.id).count()).toBe(1)
  })

  it('skips vocab whose book failed to download, but keeps book-less vocab', async () => {
    installFetch([serverVocab, { ...serverVocab, id: 'v-2', word: 'libre', bookId: null }])
    vi.spyOn(db.books, 'add').mockRejectedValueOnce(new Error('quota'))

    await syncService.downloadFromCloud()

    expect(await db.books.count()).toBe(0)
    expect(await db.vocabulary.get('v-1')).toBeUndefined()
    expect((await db.vocabulary.get('v-2'))?.bookId).toBeUndefined()
  })

  it('sync repairs a row left holding the server id and pushes it once with its own updatedAt', async () => {
    const OLD = Date.parse('2026-10-02T00:00:00.000Z')
    await db.books.add({
      id: 'local-book-1', title: 'Cloud Book', author: '', totalPages: 1, format: 'epub', coverImage: null,
      structureSource: 'native', processingStatus: 'complete', createdAt: OLD, updatedAt: OLD,
      lastReadAt: null, lastAccessedSectionId: null, lastAccessedScrollProgress: null, lastAccessedWordIndex: null,
      completedAt: null, remoteId: 'rb-1', catalogId: 'cat-1',
    } as Parameters<typeof db.books.add>[0])
    installFetch([])
    reload()
    await syncService.sync() // first sync sets the push cursor past OLD

    // A row written by the pre-fix download, edited after it (stranded edit).
    await db.vocabulary.add({
      id: 'v-1', word: 'hola', pronunciation: '', translation: '', targetLanguage: '', contextSentence: '',
      explanation: 'stranded edit', bookTitle: '', sectionTitle: '', pageNumber: 0, bookId: 'rb-1',
      reviewCount: 0, lastReviewedAt: null, createdAt: OLD, updatedAt: OLD,
    })
    reload()
    await syncService.sync()

    expect((await db.vocabulary.get('v-1'))?.bookId).toBe('local-book-1')
    expect(lastPushedVocab()).toEqual([
      expect.objectContaining({ id: 'v-1', bookId: 'rb-1', explanation: 'stranded edit', updatedAt: new Date(OLD).toISOString() }),
    ])

    // Once repaired it is an ordinary row again: an unchanged reload pushes nothing.
    reload()
    await syncService.sync()
    expect(lastPushedVocab()).toEqual([])
  })
})

// KAN-397: /sync pages chapters and sections. A capped first page used to be the
// whole pull, so a fresh device lost the rest and its watermark moved past them.
describe('sync pull paging (KAN-397)', () => {
  const realFetch = globalThis.fetch
  type Internals = { hasInitSynced: boolean; isSyncing: boolean; token: string | null; tokenExp: number }
  const internals = () => syncService as unknown as Internals
  const T = '2026-11-01T00:00:00.000Z'
  const FIRST_SYNCED_AT = '2026-11-10T12:00:00.000Z'
  const PAGE = 3

  const serverBook = { id: 'rb-big', customTitle: 'Big Book', catalogId: 'cat-big', updatedAt: T, deletedAt: null }
  const serverChapter = { id: 'ch-big', bookId: 'rb-big', title: 'C', sortOrder: 0, updatedAt: T }
  const serverSections = Array.from({ length: 7 }, (_, i) => ({
    id: `sec-${i}`, bookId: 'rb-big', chapterId: 'ch-big', title: `S${i}`, sortOrder: i,
    startPage: 1, endPage: 1, scrollProgress: 0, isRead: false, readAt: null, updatedAt: T,
  }))

  let requests: Array<{ lastSyncedAt: string; changes: Record<string, unknown>; pullCursor?: { sections?: string } }>

  // Pages the first `count` sections by id like the server; `failPage` answers that request with a 500.
  function installFetch(opts: { failPage?: number; count?: number } = {}) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url === '/api/auth/token') return json({ token: 'fake.jwt.token' })
      if (url.endsWith('/sync')) {
        const req = JSON.parse(init!.body as string)
        requests.push(req)
        if (opts.failPage === requests.length) return new Response('', { status: 500 })
        const after = req.pullCursor?.sections
        const rest = serverSections.slice(0, opts.count).filter(s => !after || s.id > after)
        const page = rest.slice(0, PAGE)
        const first = !req.pullCursor
        return json({
          syncedAt: first ? FIRST_SYNCED_AT : new Date().toISOString(),
          serverChanges: {
            books: first ? [serverBook] : [], chapters: first ? [serverChapter] : [], sections: page,
            vocabulary: [], settings: null,
          },
          failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
          pullCursor: rest.length > PAGE ? { sections: page[page.length - 1].id } : null,
        })
      }
      if (url.endsWith('/summary')) return json({ catalog: { format: 'epub', title: 'Big Book', author: '' } })
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
  }

  const localSectionIds = async () => (await db.sections.toArray()).map(s => s.id).sort()

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await db.delete()
    await db.open()
    localStorage.clear()
    requests = []
    internals().token = null
    internals().tokenExp = 0
    internals().hasInitSynced = false
    internals().isSyncing = false
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    localStorage.clear()
    internals().hasInitSynced = false
    internals().isSyncing = false
    vi.restoreAllMocks()
  })

  it('a fresh-device sync pulls every page, and keeps the first page watermark', async () => {
    installFetch()
    await syncService.sync()

    expect(await localSectionIds()).toEqual(serverSections.map(s => s.id))
    expect(requests).toHaveLength(3)
    expect(requests.slice(1).map(r => r.pullCursor)).toEqual([{ sections: 'sec-2' }, { sections: 'sec-5' }])
    for (const r of requests.slice(1)) {
      expect(r.lastSyncedAt).toBe(requests[0].lastSyncedAt)
      expect(r.changes).toMatchObject({ books: [], chapters: [], sections: [], vocabulary: [], settings: null })
    }
    expect(localStorage.getItem('nibble_lastSyncedAt')).toBe(FIRST_SYNCED_AT)
  })

  it('Download from Cloud pulls every page', async () => {
    installFetch()
    await syncService.downloadFromCloud()

    expect(await localSectionIds()).toEqual(serverSections.map(s => s.id))
    expect(localStorage.getItem('nibble_lastSyncedAt')).toBe(FIRST_SYNCED_AT)
  })

  it('a failed continuation page fails the sync without advancing the watermark', async () => {
    installFetch({ failPage: 2 })
    await syncService.sync().catch(() => {})

    expect(localStorage.getItem('nibble_lastSyncedAt')).toBeNull()
    expect(await db.sections.count()).toBe(0)
  })

  it('a single-page pull makes one request', async () => {
    installFetch({ count: PAGE })
    await syncService.sync()

    expect(requests).toHaveLength(1)
    expect(await localSectionIds()).toEqual(['sec-0', 'sec-1', 'sec-2'])
  })
})

// KAN-402: runSync() clears firstDirtyAt the moment it starts. A push that then
// failed left it null, so flushPending() (Sign Out) resolved true with no request
// and IndexedDB was wiped with the rows never pushed, and nothing retried them
// until the next local write.
describe('a failed sync stays pending (KAN-402)', () => {
  const realFetch = globalThis.fetch
  type Internals = {
    hasInitSynced: boolean
    isSyncing: boolean
    token: string | null
    tokenExp: number
    firstDirtyAt: number | null
    debounceTimer: ReturnType<typeof setTimeout> | null
  }
  const internals = () => syncService as unknown as Internals
  const okBody = {
    syncedAt: '2026-11-13T00:00:00.000Z',
    serverChanges: { books: [], chapters: [], sections: [], vocabulary: [], settings: null },
    failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
  }
  let syncCalls: number

  // Answers the n-th POST /sync with responses[n], or the last entry once they run out.
  function install(responses: Array<number | 'reject' | 'hang'>) {
    syncCalls = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url === '/api/auth/token') {
        return new Response(JSON.stringify({ token: 'fake.jwt.token' }), { status: 200 })
      }
      if (url.endsWith('/sync')) {
        const r = responses[Math.min(syncCalls++, responses.length - 1)]
        if (r === 'reject') throw new TypeError('Failed to fetch')
        if (r === 'hang') {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
          })
        }
        return new Response(r === 200 ? JSON.stringify(okBody) : '', { status: r })
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
  }

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await db.delete()
    await db.open()
    localStorage.clear()
    const s = internals()
    s.token = null
    s.tokenExp = 0
    s.hasInitSynced = true
    s.isSyncing = false
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    localStorage.clear()
    vi.restoreAllMocks()
  })

  /** Pull the armed retry out of setTimeout so the test can see its delay and run it. */
  function captureRetry() {
    const realSetTimeout = globalThis.setTimeout
    const armed: Array<{ fn: () => void; ms: number }> = []
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== undefined && ms >= 30_000) {
        armed.push({ fn, ms })
        return 0 as unknown as ReturnType<typeof setTimeout>
      }
      return realSetTimeout(fn, ms)
    }) as typeof setTimeout)
    return armed
  }

  it('Sign Out after a failed push issues a real /sync instead of resolving with nothing pending', async () => {
    install([502, 200])
    syncService.markDirty()
    expect(await syncService.sync()).toEqual({ status: 'failed', reason: 'Sync request failed: HTTP 502' })

    // Pre-fix: firstDirtyAt was null here and flushPending resolved true with 1 request.
    expect(internals().firstDirtyAt).not.toBeNull()
    expect(await syncService.flushPending(8000)).toBe(true)
    expect(syncCalls).toBe(2)
    expect(internals().firstDirtyAt).toBeNull()
  })

  it('a network error re-arms too, and flushPending reports false when the retry also fails', async () => {
    install(['reject'])
    syncService.markDirty()
    expect((await syncService.sync()).status).toBe('failed')
    expect(await syncService.flushPending(8000)).toBe(false)
    expect(syncCalls).toBe(2)
  })

  it('retries on its own with no new write, backing off 30s then 60s', async () => {
    const armed = captureRetry()
    install([500, 500, 200])
    expect((await syncService.sync()).status).toBe('failed')
    expect(armed.map(a => a.ms)).toEqual([30_000])

    armed[0].fn()
    await vi.waitFor(() => expect(syncCalls).toBe(2))
    await vi.waitFor(() => expect(armed.map(a => a.ms)).toEqual([30_000, 60_000]))

    armed[1].fn()
    await vi.waitFor(() => expect(syncCalls).toBe(3))
    await vi.waitFor(() => expect(internals().firstDirtyAt).toBeNull())
    // The push landed: no further retry, and the next failure starts back at 30s.
    expect(armed).toHaveLength(2)
    install([500])
    expect((await syncService.sync()).status).toBe('failed')
    expect(armed[2].ms).toBe(30_000)
  })

  it('keeps the earliest dirty time so the max-wait cap still counts from the first unpushed write', async () => {
    install([500])
    syncService.markDirty()
    const dirtyAt = internals().firstDirtyAt
    if (internals().debounceTimer) clearTimeout(internals().debounceTimer!)
    internals().debounceTimer = null
    await syncService.sync()
    expect(internals().firstDirtyAt).toBe(dirtyAt)
  })

  it('does not re-arm when destroy() aborted the sync (Sign Out after the flush gave up)', async () => {
    install(['hang'])
    syncService.markDirty()
    const run = syncService.sync()
    await vi.waitFor(() => expect(syncCalls).toBe(1))
    syncService.destroy()
    expect(await run).toEqual({ status: 'failed', reason: 'sync was cancelled' })
    expect(internals().firstDirtyAt).toBeNull()
    expect(internals().debounceTimer).toBeNull()
  })
})

describe('a partial sync stays pending (KAN-403)', () => {
  const realFetch = globalThis.fetch
  type Internals = {
    hasInitSynced: boolean
    isSyncing: boolean
    token: string | null
    tokenExp: number
    firstDirtyAt: number | null
    consecutiveFailures: number
  }
  const internals = () => syncService as unknown as Internals
  // Section ids each POST /sync carried, and the ids the n-th response rejects
  // (the last entry repeats once they run out).
  let pushedSections: string[][]
  let rejects: string[][]

  function install() {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
      if (url === '/api/auth/token') {
        return new Response(JSON.stringify({ token: 'fake.jwt.token' }), { status: 200 })
      }
      if (url.endsWith('/sync')) {
        const req = JSON.parse(init!.body as string)
        const n = pushedSections.length
        pushedSections.push((req.changes.sections as Array<{ id: string }>).map(s => s.id))
        return new Response(JSON.stringify({
          syncedAt: new Date().toISOString(),
          serverChanges: { books: [], chapters: [], sections: [], vocabulary: [], settings: null },
          failedEntities: { books: [], chapters: [], sections: rejects[Math.min(n, rejects.length - 1)], vocabulary: [] },
        }), { status: 200 })
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch
  }

  /** Pull the armed retry out of setTimeout so the test can see its delay and run it. */
  function captureRetry() {
    const realSetTimeout = globalThis.setTimeout
    const armed: Array<{ fn: () => void; ms: number }> = []
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== undefined && ms >= 30_000) {
        armed.push({ fn, ms })
        return 0 as unknown as ReturnType<typeof setTimeout>
      }
      return realSetTimeout(fn, ms)
    }) as typeof setTimeout)
    return armed
  }

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await db.delete()
    await db.open()
    localStorage.clear()
    pushedSections = []
    rejects = [[]]
    const s = internals()
    s.token = null
    s.tokenExp = 0
    s.hasInitSynced = true
    s.isSyncing = false
    const now = Date.now()
    await db.books.add({
      id: 'local-book-1', title: 'Book', author: '', totalPages: 10, format: 'epub', coverImage: null,
      structureSource: 'native', processingStatus: 'complete', createdAt: now, updatedAt: now,
      lastReadAt: null, lastAccessedSectionId: null, lastAccessedScrollProgress: null, lastAccessedWordIndex: null,
      completedAt: null, remoteId: 'remote-book-1', catalogId: 'cat-1',
    } as Parameters<typeof db.books.add>[0])
    await db.sections.add({
      id: 'sec-1', chapterId: 'ch-1', bookId: 'local-book-1', title: 'S', order: 0, startPage: 1, endPage: 1,
      extractedText: 'text', isRead: true, readAt: now, lastPageViewed: null, scrollProgress: 0, updatedAt: now,
    } as Parameters<typeof db.sections.add>[0])
    localStorage.setItem('nibble_lastPushedAt', String(now - 1000))
    install()
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('Sign Out after a partial push pushes the rejected row again instead of resolving with nothing pending', async () => {
    rejects = [['sec-1'], []]
    syncService.markDirty()
    expect(await syncService.sync()).toEqual({ status: 'partial', reason: '1 item will retry' })

    // Pre-fix: firstDirtyAt was null here and flushPending resolved true with no request.
    expect(internals().firstDirtyAt).not.toBeNull()
    expect(await syncService.flushPending(8000)).toBe(true)
    expect(pushedSections).toEqual([['sec-1'], ['sec-1']])
    expect(internals().firstDirtyAt).toBeNull()
  })

  it('retries on its own with no new write, and the backoff keeps growing while the row is rejected', async () => {
    const armed = captureRetry()
    rejects = [['sec-1'], ['sec-1'], []]
    expect((await syncService.sync()).status).toBe('partial')
    expect(armed.map(a => a.ms)).toEqual([30_000])

    armed[0].fn()
    await vi.waitFor(() => expect(pushedSections).toHaveLength(2))
    await vi.waitFor(() => expect(armed.map(a => a.ms)).toEqual([30_000, 60_000]))

    armed[1].fn()
    await vi.waitFor(() => expect(pushedSections).toHaveLength(3))
    await vi.waitFor(() => expect(internals().firstDirtyAt).toBeNull())
    expect(pushedSections[2]).toEqual(['sec-1'])
    // The row landed: no further retry, and the backoff is reset.
    expect(armed).toHaveLength(2)
    expect(internals().consecutiveFailures).toBe(0)
  })

  it('a row the server always rejects backs off to the 5min ceiling, not a 30s loop', async () => {
    const armed = captureRetry()
    rejects = [['sec-1']]
    expect((await syncService.sync()).status).toBe('partial')
    for (let i = 0; i < 6; i++) {
      armed[i].fn()
      await vi.waitFor(() => expect(armed).toHaveLength(i + 2))
    }
    expect(armed.map(a => a.ms)).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000])
  })

  it('a clean sync arms no retry and leaves nothing pending', async () => {
    syncService.markDirty()
    const armed = captureRetry()
    expect(await syncService.sync()).toEqual({ status: 'complete' })
    expect(internals().firstDirtyAt).toBeNull()
    expect(armed).toHaveLength(0)
    expect(await syncService.flushPending(8000)).toBe(true)
    expect(pushedSections).toHaveLength(1)
  })
})

// Regression coverage for KAN-421: a local book whose remoteId the server no
// longer returns (hard-deleted by the 30-day cleanup job) was deleted on the
// init sync without ever asking, even with Warn before sync on.
describe('init sync — hard-deleted book honours Warn before sync (KAN-421)', () => {
  const realFetch = globalThis.fetch
  type Internals = { hasInitSynced: boolean; isSyncing: boolean; token: string | null; tokenExp: number; conflictResolver: unknown }
  const internals = () => syncService as unknown as Internals
  const syncedAt = '2026-11-25T00:00:00.000Z'
  const emptyServer = {
    syncedAt,
    serverChanges: { books: [], chapters: [], sections: [], vocabulary: [], settings: null },
    failedEntities: { books: [], chapters: [], sections: [], vocabulary: [] },
  }

  const seedOrphanBook = async () => {
    const now = Date.now()
    await db.books.add({
      id: 'local-gone',
      title: 'Gone',
      author: 'A',
      totalPages: 5,
      createdAt: now,
      updatedAt: now,
      remoteId: 'remote-gone',
    } as Parameters<typeof db.books.add>[0])
    await db.sections.add({
      id: 'sec-gone',
      chapterId: 'ch-gone',
      bookId: 'local-gone',
      title: 'Sec',
      order: 0,
      startPage: 1,
      endPage: 5,
      isRead: true,
      readAt: now,
      lastPageViewed: null,
      scrollProgress: 0.5,
      updatedAt: now,
      extractedText: null,
      richContent: null,
    } as Parameters<typeof db.sections.add>[0])
    await db.vocabulary.add({
      id: 'v-gone',
      word: 'gone',
      pronunciation: '',
      translation: '',
      targetLanguage: '',
      contextSentence: '',
      explanation: null,
      bookTitle: 'Gone',
      sectionTitle: 'Sec',
      pageNumber: 1,
      bookId: 'local-gone',
      reviewCount: 0,
      lastReviewedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Parameters<typeof db.vocabulary.add>[0])
  }

  const survivors = async () => ({
    book: (await db.books.get('local-gone')) !== undefined,
    section: (await db.sections.get('sec-gone')) !== undefined,
    vocab: (await db.vocabulary.get('v-gone')) !== undefined,
  })

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await db.delete()
    await db.open()
    localStorage.clear()
    internals().token = null
    internals().tokenExp = 0
    internals().hasInitSynced = false
    internals().isSyncing = false
    installFetchMock({ status: 200, body: emptyServer })
    await seedOrphanBook()
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    localStorage.clear()
    vi.restoreAllMocks()
    internals().conflictResolver = null
    internals().token = null
    internals().tokenExp = 0
  })

  it("asks first, and 'Keep Local' keeps the book, its sections and its vocab", async () => {
    localStorage.setItem('bbb-settings', JSON.stringify({ warnBeforeSync: true }))
    const resolver = vi.fn(async () => 'local' as const)
    syncService.onConflict(resolver)

    await syncService.sync()

    expect(resolver).toHaveBeenCalledWith({ localOnlyBooks: 1, cloudOnlyBooks: 0, cloudDeletedBooks: 0 })
    expect(await survivors()).toEqual({ book: true, section: true, vocab: true })
  })

  it("asks first, and 'Auto' still removes the book", async () => {
    localStorage.setItem('bbb-settings', JSON.stringify({ warnBeforeSync: true }))
    const resolver = vi.fn(async () => 'auto' as const)
    syncService.onConflict(resolver)

    await syncService.sync()

    expect(resolver).toHaveBeenCalledTimes(1)
    expect(await survivors()).toEqual({ book: false, section: false, vocab: false })
  })

  it('with Warn before sync off, removes the book without asking', async () => {
    const resolver = vi.fn(async () => 'local' as const)
    syncService.onConflict(resolver)

    await syncService.sync()

    expect(resolver).not.toHaveBeenCalled()
    expect(await survivors()).toEqual({ book: false, section: false, vocab: false })
  })
})
