import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { BookRepository } from '../book-repository'
import { db } from '@/lib/db/database'

describe('BookRepository', () => {
  const repo = new BookRepository()

  beforeEach(async () => {
    await db.delete()
    await db.open()
  })

  it('should create a book and return it', async () => {
    const book = await repo.create({
      title: 'Test Book',
      author: 'Author',
      totalPages: 100,
      pdfBlob: new Blob(['test']),
    })
    expect(book.id).toBeDefined()
    expect(book.structureSource).toBe('native')
    expect(book.processingStatus).toBe('pending')
  })

  it('should list all books sorted by lastReadAt desc', async () => {
    await repo.create({ title: 'Old', author: 'A', totalPages: 10, pdfBlob: new Blob(['a']) })
    const newer = await repo.create({ title: 'New', author: 'B', totalPages: 20, pdfBlob: new Blob(['b']) })
    await repo.updateLastRead(newer.id)
    const books = await repo.listAll()
    expect(books[0].title).toBe('New')
  })

  it('should delete a book and its chapters/sections', async () => {
    const book = await repo.create({ title: 'Del', author: 'A', totalPages: 10, pdfBlob: new Blob(['a']) })
    await db.chapters.add({ id: 'ch1', bookId: book.id, title: 'Ch', order: 1, startPage: 1, endPage: 10, updatedAt: Date.now() })
    await db.sections.add({ id: 's1', chapterId: 'ch1', bookId: book.id, title: 'S', order: 1, startPage: 1, endPage: 5, extractedText: null, isRead: false, readAt: null, lastPageViewed: null, scrollProgress: null, updatedAt: Date.now() })
    await repo.delete(book.id)
    expect(await db.books.get(book.id)).toBeUndefined()
    expect(await db.chapters.where('bookId').equals(book.id).count()).toBe(0)
    expect(await db.sections.where('bookId').equals(book.id).count()).toBe(0)
  })

  it('should delete vocabulary belonging to the deleted book and leave unrelated vocab alone', async () => {
    const book = await repo.create({ title: 'Vocab Book', author: 'A', totalPages: 10, pdfBlob: new Blob(['a']) })
    const otherBook = await repo.create({ title: 'Other Book', author: 'B', totalPages: 10, pdfBlob: new Blob(['b']) })
    const now = Date.now()
    await db.vocabulary.bulkAdd([
      { id: 'v1', word: 'foo', pronunciation: '', translation: 't', targetLanguage: 'en', contextSentence: '', explanation: null, bookTitle: 'Vocab Book', sectionTitle: '', pageNumber: 1, bookId: book.id, reviewCount: 0, lastReviewedAt: null, createdAt: now, updatedAt: now },
      { id: 'v2', word: 'bar', pronunciation: '', translation: 't', targetLanguage: 'en', contextSentence: '', explanation: null, bookTitle: 'Vocab Book', sectionTitle: '', pageNumber: 2, bookId: book.id, reviewCount: 0, lastReviewedAt: null, createdAt: now, updatedAt: now },
      { id: 'v3', word: 'baz', pronunciation: '', translation: 't', targetLanguage: 'en', contextSentence: '', explanation: null, bookTitle: 'Other Book', sectionTitle: '', pageNumber: 1, bookId: otherBook.id, reviewCount: 0, lastReviewedAt: null, createdAt: now, updatedAt: now },
    ])
    await repo.delete(book.id)
    expect(await db.vocabulary.where('bookId').equals(book.id).count()).toBe(0)
    expect(await db.vocabulary.where('bookId').equals(otherBook.id).count()).toBe(1)
    expect((await db.vocabulary.get('v3'))?.word).toBe('baz')
  })

  // KAN-443: a book push only carries the fields this device changed, keyed off these markers.
  it('marks a rename as a title change and a read as a position change, not the other way round', async () => {
    const book = await repo.create({ title: 'Old', author: 'A', totalPages: 10, pdfBlob: new Blob(['a']) })

    await repo.updateLastAccessed(book.id, 'sec-1', 40, 3)
    let row = await db.books.get(book.id)
    expect(row?.positionUpdatedAt).toBe(row?.updatedAt)
    expect(row?.titleUpdatedAt).toBeUndefined()

    await new Promise((r) => setTimeout(r, 2))
    await repo.updateDetails(book.id, { title: 'New' })
    const renamed = await db.books.get(book.id)
    expect(renamed?.titleUpdatedAt).toBe(renamed?.updatedAt)
    expect(renamed?.positionUpdatedAt).toBe(row?.positionUpdatedAt)

    await repo.updateDetails(book.id, { author: 'B' })
    row = await db.books.get(book.id)
    expect(row?.titleUpdatedAt).toBe(renamed?.titleUpdatedAt) // an author edit is not a rename
  })

  // Regression coverage for KAN-323: PUT /books/:id/metadata writes the SHARED
  // book_catalog row, so a personal rename used to rename the book for every other
  // user holding the same file_hash (and rewrote the Marketplace listing + the fuzzy
  // upload dedup). A rename must stay local + /sync-borne (books.custom_title).
  describe('updateDetails — never pushes a rename to the shared catalog', () => {
    const realFetch = globalThis.fetch

    afterEach(() => {
      globalThis.fetch = realFetch
      vi.restoreAllMocks()
    })

    async function syncedBook(title: string) {
      const book = await repo.create({ title, author: 'A', totalPages: 10, pdfBlob: new Blob(['a']) })
      await db.books.update(book.id, { remoteId: 'remote-book-1' })
      return book
    }

    it('issues no backend request at all for a title-only edit', async () => {
      const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }))
      globalThis.fetch = fetchSpy as unknown as typeof fetch

      const book = await syncedBook('Old Title')
      const res = await repo.updateDetails(book.id, { title: 'My Private Rename' })

      expect(res.backendSyncFailed).toBe(false)
      // Not even the token fetch — there is nothing left to send.
      expect(fetchSpy).not.toHaveBeenCalled()
      // …and the rename is still persisted locally for /sync to carry up.
      expect((await db.books.get(book.id))?.title).toBe('My Private Rename')
    })

    it('still pushes author (no per-user column) but strips title from the payload', async () => {
      const urls: string[] = []
      let sentBody: Record<string, unknown> | null = null
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
        urls.push(url)
        if (url === '/api/auth/token') {
          return new Response(JSON.stringify({ token: 'fake.jwt.token' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        sentBody = JSON.parse(init?.body as string)
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch

      const book = await syncedBook('Old Title')
      await repo.updateDetails(book.id, { title: 'My Private Rename', author: 'New Author' })

      expect(urls.some(u => u.includes('/metadata'))).toBe(true)
      expect(sentBody).toEqual({ author: 'New Author' })
      expect(sentBody).not.toHaveProperty('title')
      expect((await db.books.get(book.id))?.title).toBe('My Private Rename')
    })

    // KAN-426: /sync never carries author, so a failed push is only recovered by
    // an explicit retry — which must send the CURRENT local author.
    it('retryAuthorPush re-sends the current local author after a failed push', async () => {
      const metadataBodies: Record<string, unknown>[] = []
      let failMetadata = true
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
        if (url === '/api/auth/token') {
          return new Response(JSON.stringify({ token: 'fake.jwt.token' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        metadataBodies.push(JSON.parse(init?.body as string))
        if (failMetadata) throw new TypeError('Failed to fetch')
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch
      vi.spyOn(console, 'warn').mockImplementation(() => {})

      const book = await syncedBook('Title')
      expect((await repo.updateDetails(book.id, { author: 'First Edit' })).backendSyncFailed).toBe(true)

      // A newer local edit lands before the retry; the retry must not resurrect 'First Edit'.
      await db.books.update(book.id, { author: 'Second Edit' })
      failMetadata = false
      expect((await repo.retryAuthorPush(book.id)).backendSyncFailed).toBe(false)

      expect(metadataBodies).toEqual([{ author: 'First Edit' }, { author: 'Second Edit' }])
    })

    it('retryAuthorPush reports failure when the PUT is rejected', async () => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : (input as Request).url ?? String(input)
        if (url === '/api/auth/token') {
          return new Response(JSON.stringify({ token: 'fake.jwt.token' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('{}', { status: 502 })
      }) as typeof fetch
      vi.spyOn(console, 'warn').mockImplementation(() => {})

      const book = await syncedBook('Title')
      expect((await repo.retryAuthorPush(book.id)).backendSyncFailed).toBe(true)
    })
  })
})
