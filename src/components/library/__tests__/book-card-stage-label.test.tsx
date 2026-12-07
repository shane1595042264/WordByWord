import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { BookWithProgress } from '@/hooks/use-books'

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}))

let stage: string | null = null
vi.mock('@/hooks/use-processing-status', () => ({
  useProcessingStatus: () => ({
    data: { status: 'processing', progress: 50, stage },
    pollError: null,
    retry: vi.fn(),
  }),
}))

import { BookCard } from '../book-card'

const book: BookWithProgress = {
  id: 'book-1',
  title: 'Processing Book',
  author: 'Author',
  totalPages: 10,
  coverImage: null,
  structureSource: 'native',
  processingStatus: 'processing',
  createdAt: 0,
  updatedAt: 0,
  lastReadAt: null,
  lastAccessedSectionId: null,
  lastAccessedScrollProgress: null,
  lastAccessedWordIndex: null,
  completedAt: null,
  remoteId: 'remote-1',
  jobId: 'job-1',
  progress: { read: 0, total: 0, percentage: 0 },
}

describe('BookCard processing stage label (KAN-442)', () => {
  // Every stage name nibble-api's processing.service.ts passes to advance().
  it.each([
    ['download', 'Downloading...'],
    ['metadata', 'Reading metadata...'],
    ['toc', 'Parsing TOC...'],
    ['structure', 'Building structure...'],
    ['text_extraction', 'Extracting text...'],
    ['mathpix', 'Reading equations...'],
    ['ocr', 'Running OCR...'],
    ['cover', 'Generating cover...'],
    ['finalize', 'Finalizing...'],
    ['parse', 'Parsing EPUB...'],
  ])('labels the backend stage %s', (name, label) => {
    stage = name
    render(<BookCard book={book} />)
    expect(screen.getByText(label)).toBeTruthy()
    expect(screen.queryByText('Processing...')).toBeNull()
  })

  it('falls back to Processing... for an unknown stage', () => {
    stage = 'something_new'
    render(<BookCard book={book} />)
    expect(screen.getByText('Processing...')).toBeTruthy()
  })
})
