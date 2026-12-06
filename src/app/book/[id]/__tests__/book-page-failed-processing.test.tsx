import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Suspense } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { BookDetail } from '@/hooks/use-book-detail'
import { db } from '@/lib/db/database'

// KAN-441: the book page offered 'Process All Chapters with AI' on a failed
// server upload. With no chapters it marked the book 'complete' and the card's
// server Retry vanished for good. The page now offers that Retry instead.

let book: BookDetail | null = null
const refresh = vi.fn()
vi.mock('@/hooks/use-book-detail', () => ({
  useBookDetail: () => ({ book, loading: false, error: null, refresh }),
}))
vi.mock('@/components/app-header', () => ({ AppHeader: () => null }))
vi.mock('@/components/dashboard/progress-drilldown', () => ({ ProgressDrilldown: () => null }))
vi.mock('@/components/dashboard/process-button', () => ({ ProcessButton: () => <button>Process All Chapters with AI</button> }))
vi.mock('@/components/dashboard/chapter-accordion', () => ({
  attachSectionsToChapters: vi.fn(),
  buildChaptersFromDividers: vi.fn(),
}))
const toastError = vi.fn()
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => toastError(...a), info: vi.fn() } }))

import BookDashboardPage from '../page'

function makeBook(overrides: Partial<BookDetail>): BookDetail {
  return {
    id: 'b1', title: 'Fixture Book', author: 'A', totalPages: 10, processingStatus: 'error',
    updatedAt: 1234, jobId: 'old-job', chapters: [], allSections: [], progress: { read: 0, total: 0, percentage: 0 },
    ...overrides,
  } as unknown as BookDetail
}

async function renderPage() {
  const params = Promise.resolve({ id: 'b1' })
  await act(async () => {
    render(<Suspense fallback={null}><BookDashboardPage params={params} /></Suspense>)
  })
  await screen.findAllByText('Fixture Book')
}

const processButton = () => screen.queryByRole('button', { name: 'Process All Chapters with AI' })
const retryButton = () => screen.queryByRole('button', { name: 'Retry processing' })

describe('Book page on a failed server upload (KAN-441)', () => {
  const fetchMock = vi.fn()

  beforeEach(async () => {
    book = null
    refresh.mockReset()
    toastError.mockReset()
    await db.books.clear()
    fetchMock.mockReset()
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/token') return new Response(JSON.stringify({ token: 't' }))
      if (url.endsWith('/processing/old-job/retry')) return new Response(JSON.stringify({ jobId: 'new-job' }))
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => vi.unstubAllGlobals())

  it('offers the server Retry, not the client-side run, on an empty failed book', async () => {
    book = makeBook({})
    await db.books.add({ id: 'b1', processingStatus: 'error', jobId: 'old-job', updatedAt: 1234 } as any)
    await renderPage()

    expect(processButton()).toBeNull()
    fireEvent.click(retryButton()!)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/processing\/old-job\/retry$/), expect.anything())
    const row = await db.books.get('b1')
    expect(row?.jobId).toBe('new-job')
    expect(row?.processingStatus).toBe('processing')
    expect(row?.updatedAt).toBe(1234)
  })

  it('shows the server message when the retry is refused', async () => {
    book = makeBook({})
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/token') return new Response(JSON.stringify({ token: 't' }))
      return new Response(JSON.stringify({ error: 'This file is already being processed' }), { status: 409 })
    })
    await renderPage()

    fireEvent.click(retryButton()!)
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('This file is already being processed', expect.anything()))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('shows neither button while the server job is running', async () => {
    book = makeBook({ processingStatus: 'processing' })
    await renderPage()

    expect(processButton()).toBeNull()
    expect(retryButton()).toBeNull()
    expect(screen.getByText('Processing on the server...')).toBeTruthy()
  })

  it('control: a client-side AI failure (no job, has chapters) keeps the client-side run', async () => {
    book = makeBook({ jobId: undefined, chapters: [{ id: 'c1', sections: [] }] as any })
    await renderPage()

    expect(processButton()).not.toBeNull()
    expect(retryButton()).toBeNull()
  })

  it('control: a complete book shows neither', async () => {
    book = makeBook({ processingStatus: 'complete' })
    await renderPage()

    expect(processButton()).toBeNull()
    expect(retryButton()).toBeNull()
  })
})
