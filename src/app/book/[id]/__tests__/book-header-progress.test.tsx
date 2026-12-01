import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Suspense } from 'react'
import { act, render, screen } from '@testing-library/react'
import type { BookDetail } from '@/hooks/use-book-detail'
import type { Section } from '@/lib/db/models'
import { computeSectionProgress } from '@/lib/repositories/section-repository'

// KAN-432: the book page header recomputed its own percentage from fully-read
// sections only, so it disagreed with the library card (partial scroll ignored,
// and 199 of 200 read rounded up to 100%). It now shows book.progress.

let book: BookDetail | null = null
vi.mock('@/hooks/use-book-detail', () => ({
  useBookDetail: () => ({ book, loading: false, error: null, refresh: vi.fn() }),
}))
vi.mock('@/components/app-header', () => ({ AppHeader: () => null }))
vi.mock('@/components/dashboard/progress-drilldown', () => ({ ProgressDrilldown: () => null }))
vi.mock('@/components/dashboard/process-button', () => ({ ProcessButton: () => null }))
vi.mock('@/components/dashboard/chapter-accordion', () => ({
  attachSectionsToChapters: vi.fn(),
  buildChaptersFromDividers: vi.fn(),
}))

import BookDashboardPage from '../page'

function makeBook(sections: Pick<Section, 'isRead' | 'scrollProgress'>[], completedAt?: number): BookDetail {
  const allSections = sections.map((s, i) => ({
    id: `s${i}`, bookId: 'b1', chapterId: 'c1', title: `Section ${i + 1}`, order: i, ...s,
  })) as unknown as Section[]
  return {
    id: 'b1', title: 'Fixture Book', author: 'A', totalPages: 10, processingStatus: 'complete',
    completedAt, chapters: [], allSections, progress: computeSectionProgress(allSections),
  } as unknown as BookDetail
}

async function renderPage() {
  const params = Promise.resolve({ id: 'b1' })
  await act(async () => {
    render(<Suspense fallback={null}><BookDashboardPage params={params} /></Suspense>)
  })
  const label = await screen.findByText(/sections read|Finished/)
  const row = label.parentElement!
  const percent = row.querySelector('.font-display')!.textContent
  const bar = row.parentElement!.querySelector<HTMLElement>('.bg-primary')!.style.width
  return { label: label.textContent, percent, bar }
}

describe('Book page header progress (KAN-432)', () => {
  beforeEach(() => { book = null })

  it('counts partial scroll in unread sections, like the library card', async () => {
    book = makeBook([
      { isRead: false, scrollProgress: 80 },
      { isRead: false, scrollProgress: 0 },
      { isRead: false, scrollProgress: 0 },
      { isRead: false, scrollProgress: 0 },
    ])
    const { label, percent, bar } = await renderPage()
    expect(label).toBe('0 of 4 sections read')
    expect(percent).toBe('20%')
    expect(bar).toBe('20%')
  })

  it('caps 199 of 200 read at 99%, not 100%', async () => {
    book = makeBook(Array.from({ length: 200 }, (_, i) => ({ isRead: i < 199, scrollProgress: 0 })))
    const { label, percent, bar } = await renderPage()
    expect(label).toBe('199 of 200 sections read')
    expect(percent).toBe('99%')
    expect(bar).toBe('99%')
  })

  it('control: a fully read, finished book shows 100% and Finished', async () => {
    book = makeBook([{ isRead: true, scrollProgress: 100 }, { isRead: true, scrollProgress: 100 }], 1000)
    const { label, percent, bar } = await renderPage()
    expect(label).toBe('Finished')
    expect(percent).toBe('100%')
    expect(bar).toBe('100%')
  })
})
