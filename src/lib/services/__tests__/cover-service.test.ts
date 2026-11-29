import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { db } from '@/lib/db/database'
import { generateCover } from '@/lib/services/cover-service'

// KAN-427: Generate Cover fetched /books/undefined/summary for an unsynced book, and a
// failed lookup (token or non-2xx) read as "No cover available".

const markDirty = vi.fn()
vi.mock('@/lib/services/sync-service', () => ({ syncService: { markDirty } }))

const renderPageToImage = vi.fn()
vi.mock('@/lib/services/pdf-service', () => ({
  PDFService: class { renderPageToImage = renderPageToImage },
}))

describe('generateCover() (KAN-427)', () => {
  const realFetch = globalThis.fetch
  let urls: string[]
  let tokenStatus: number
  let summary: () => Response

  beforeEach(async () => {
    await db.delete()
    await db.open()
    await db.books.add({ id: 'local-1', remoteId: 'remote-1', title: 'Book' } as never)
    urls = []
    tokenStatus = 200
    summary = () => new Response(JSON.stringify({ catalog: { coverUrl: null } }), { status: 200 })
    markDirty.mockReset()
    renderPageToImage.mockReset()
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      if (url === '/api/auth/token') return new Response(JSON.stringify({ token: 't' }), { status: tokenStatus })
      if (url.endsWith('/summary')) return summary()
      throw new Error(`unexpected fetch ${url}`)
    }) as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('makes no fetch for a book without a remoteId', async () => {
    await expect(generateCover({ id: 'local-1', remoteId: undefined, pdfBlob: undefined })).resolves.toBe('unsynced')
    expect(urls).toEqual([])
  })

  it('reports a non-2xx summary as failed, not as no cover', async () => {
    summary = () => new Response('{}', { status: 500 })
    await expect(generateCover({ id: 'local-1', remoteId: 'remote-1' })).resolves.toBe('failed')
    expect(urls.at(-1)).toMatch(/\/books\/remote-1\/summary$/)
  })

  it('reports a failed token fetch as failed without calling the backend', async () => {
    tokenStatus = 401
    await expect(generateCover({ id: 'local-1', remoteId: 'remote-1' })).resolves.toBe('failed')
    expect(urls).toEqual(['/api/auth/token'])
  })

  it('reports a network error as failed', async () => {
    summary = () => { throw new TypeError('Failed to fetch') }
    await expect(generateCover({ id: 'local-1', remoteId: 'remote-1' })).resolves.toBe('failed')
  })

  it('returns none when the catalog has no cover', async () => {
    await expect(generateCover({ id: 'local-1', remoteId: 'remote-1' })).resolves.toBe('none')
    expect((await db.books.get('local-1'))?.coverImage).toBeUndefined()
  })

  it('stores the catalog coverUrl', async () => {
    summary = () => new Response(JSON.stringify({ catalog: { coverUrl: 'https://img/c.jpg' } }), { status: 200 })
    await expect(generateCover({ id: 'local-1', remoteId: 'remote-1' })).resolves.toBe('set')
    expect((await db.books.get('local-1'))?.coverImage).toBe('https://img/c.jpg')
  })

  it('uses the PDF render first and skips the catalog', async () => {
    renderPageToImage.mockResolvedValue('data:image/png;base64,x')
    const outcome = await generateCover({ id: 'local-1', remoteId: 'remote-1', pdfBlob: new Blob(['%PDF']) })
    expect(outcome).toBe('set')
    expect(urls).toEqual([])
    expect(markDirty).toHaveBeenCalled()
    expect((await db.books.get('local-1'))?.coverImage).toBe('data:image/png;base64,x')
  })

  it('falls back to the catalog when the PDF render yields nothing', async () => {
    renderPageToImage.mockResolvedValue(null)
    const outcome = await generateCover({ id: 'local-1', remoteId: undefined, pdfBlob: new Blob(['%PDF']) })
    expect(outcome).toBe('unsynced')
    expect(urls).toEqual([])
  })
})
