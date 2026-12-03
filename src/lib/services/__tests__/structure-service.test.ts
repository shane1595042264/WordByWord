import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { db } from '@/lib/db/database'

// KAN-360: saveStructure's 409 path pulls once to refresh the lock token, then retries.
// syncService.sync() is a no-op skip while another sync is in flight, so the retry
// re-sent the same stale token and the user got a false StaleBookError.

const STALE = '2026-10-01T00:00:00.000Z'
const FRESH = '2026-10-02T00:00:00.000Z'

// Mirrors the real sync() / syncAfterInFlight() contract (covered in sync-service.test.ts):
// sync() skips while a sync is in flight; syncAfterInFlight() waits it out and then pulls.
let releaseInFlight!: () => void
const fakeSync = {
  inFlight: null as Promise<void> | null,
  async pull() {
    const local = await db.books.where('remoteId').equals('remote-1').first()
    await db.books.update(local!.id, { serverUpdatedAt: new Date(FRESH).getTime() })
  },
  async sync() {
    if (this.inFlight) return { status: 'skipped', reason: 'in-progress' }
    await this.pull()
    return { status: 'complete' }
  },
  async syncAfterInFlight() {
    while (this.inFlight) await this.inFlight
    return this.sync()
  },
}

vi.mock('@/lib/services/sync-service', () => ({ syncService: fakeSync }))

describe('StructureService.saveStructure() — 409 retry with a sync in flight (KAN-360)', () => {
  const realFetch = globalThis.fetch
  let putTokens: Array<string | undefined>

  beforeEach(async () => {
    await db.delete()
    await db.open()
    await db.books.add({
      id: 'local-1',
      remoteId: 'remote-1',
      title: 'Book',
      serverUpdatedAt: new Date(STALE).getTime(),
    } as never)

    putTokens = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url === '/api/auth/token') return new Response(JSON.stringify({ token: 't' }), { status: 200 })
      if (url.endsWith('/books/remote-1/structure')) {
        const { expectedUpdatedAt } = JSON.parse(String(init?.body))
        putTokens.push(expectedUpdatedAt)
        return expectedUpdatedAt === FRESH
          ? new Response(JSON.stringify({ updatedAt: '2026-10-03T00:00:00.000Z' }), { status: 200 })
          : new Response(JSON.stringify({ error: 'STALE_BOOK', currentUpdatedAt: FRESH }), { status: 409 })
      }
      throw new Error('Unexpected fetch in test: ' + url)
    }) as typeof fetch

    fakeSync.inFlight = new Promise<void>((r) => {
      releaseInFlight = () => { fakeSync.inFlight = null; r() }
    })
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    fakeSync.inFlight = null
  })

  it('waits for the in-flight sync and retries with the refreshed token', async () => {
    const { StructureService } = await import('../structure-service')
    const save = new StructureService().saveStructure('remote-1', [{ title: 'Ch 1', startPage: 1, endPage: 5 }])

    await vi.waitFor(() => expect(putTokens).toHaveLength(1))
    // The retry must not go out while the other sync is still running.
    await new Promise((r) => setTimeout(r, 20))
    expect(putTokens).toHaveLength(1)

    releaseInFlight()
    await expect(save).resolves.toEqual({ updatedAt: '2026-10-03T00:00:00.000Z' })
    expect(putTokens).toEqual([STALE, FRESH])
  })
})

describe('StructureService.suggestFromTOC() failure copy', () => {
  const realFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = realFetch })

  function installSuggestFetch(status: number, body: unknown) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url === '/api/auth/token') return new Response(JSON.stringify({ token: 't' }), { status: 200 })
      return new Response(JSON.stringify(body), { status })
    }) as typeof fetch
  }

  // BYOK (2026-11-17): AI Suggest runs on the reader's own key; without one the
  // server's 409 already says where to add it, so its copy is shown as-is.
  it('a reader without an AI key is told to add one in Settings > AI', async () => {
    installSuggestFetch(409, { error: { code: 'AI_KEY_REQUIRED', message: 'Add your own AI key in Settings > AI to use this.', status: 409 } })
    const { StructureService } = await import('../structure-service')
    await expect(new StructureService().suggestFromTOC('remote-1', [1])).rejects.toThrow('Add your own AI key in Settings > AI to use this.')
  })

  it("keeps the server's own message for other failures (KAN-313)", async () => {
    installSuggestFetch(502, { error: { code: 'AI_ERROR', message: 'AI response was truncated', status: 502 } })
    const { StructureService } = await import('../structure-service')
    await expect(new StructureService().suggestFromTOC('remote-1', [1])).rejects.toThrow('AI response was truncated')
  })
})

// KAN-419: a rejected save used to toast a bare `Save failed: 400`, never naming the
// chapters whose ranges overlap.
describe('StructureService.saveStructure() failure copy', () => {
  const realFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = realFetch })

  function installPutFetch(status: number, body: string) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url === '/api/auth/token') return new Response(JSON.stringify({ token: 't' }), { status: 200 })
      return new Response(body, { status })
    }) as typeof fetch
  }

  it("shows the server's own message", async () => {
    const message = 'Chapter "A" (pages 1-6) overlaps chapter "C" (pages 6-10)'
    installPutFetch(400, JSON.stringify({ error: { code: 'VALIDATION_ERROR', message, status: 400 } }))
    const { StructureService } = await import('../structure-service')
    await expect(new StructureService().saveStructure('remote-1', [{ title: 'A', startPage: 1, endPage: 6 }])).rejects.toThrow(message)
  })

  it('falls back to the status for a body without the error envelope', async () => {
    installPutFetch(502, '<html>Bad Gateway</html>')
    const { StructureService } = await import('../structure-service')
    await expect(new StructureService().saveStructure('remote-1', [{ title: 'A', startPage: 1, endPage: 6 }])).rejects.toThrow('Save failed: 502')
  })
})

// KAN-435: the save re-creates every section, so the server moves the book's last-accessed
// pointer to a new id. The local row must take it too, or its next push sends the dead id back.
describe('StructureService.saveStructure() last-accessed pointer', () => {
  const realFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = realFetch })

  beforeEach(async () => {
    await db.delete()
    await db.open()
    await db.books.add({
      id: 'local-1', remoteId: 'remote-1', title: 'Book', updatedAt: 5,
      lastAccessedSectionId: 'old-sec', lastAccessedScrollProgress: 60, lastAccessedWordIndex: 42,
    } as never)
  })

  function installPut(body: unknown) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url === '/api/auth/token') return new Response(JSON.stringify({ token: 't' }), { status: 200 })
      return new Response(JSON.stringify(body), { status: 200 })
    }) as typeof fetch
  }

  it('writes the moved pointer onto the local row without touching updatedAt', async () => {
    installPut({ updatedAt: FRESH, lastAccessedSectionId: 'new-sec', lastAccessedScrollProgress: 0.57, lastAccessedWordIndex: 42 })
    const { StructureService } = await import('../structure-service')
    await new StructureService().saveStructure('remote-1', [{ title: 'Ch 1', startPage: 1, endPage: 5 }])
    expect(await db.books.get('local-1')).toMatchObject({
      lastAccessedSectionId: 'new-sec', lastAccessedScrollProgress: 57, lastAccessedWordIndex: 42,
      serverUpdatedAt: new Date(FRESH).getTime(), updatedAt: 5,
    })
  })

  it('leaves the pointer alone when the server did not move it', async () => {
    installPut({ updatedAt: FRESH })
    const { StructureService } = await import('../structure-service')
    await new StructureService().saveStructure('remote-1', [{ title: 'Ch 1', startPage: 1, endPage: 5 }])
    expect(await db.books.get('local-1')).toMatchObject({
      lastAccessedSectionId: 'old-sec', lastAccessedScrollProgress: 60, lastAccessedWordIndex: 42,
    })
  })
})
