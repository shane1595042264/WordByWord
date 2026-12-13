import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import type { Section } from '@/lib/db/models'
import { HeatmapGrid } from '../heatmap-grid'

// Focusing a square opens its Radix tooltip, which measures with ResizeObserver; jsdom has none.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver

function section(id: string, overrides: Partial<Section> = {}): Section {
  return {
    id,
    chapterId: 'ch-1',
    bookId: 'book-1',
    title: id,
    order: 0,
    startPage: 1,
    endPage: 5,
    extractedText: null,
    isRead: false,
    readAt: null,
    lastPageViewed: null,
    scrollProgress: null,
    updatedAt: 0,
    ...overrides,
  }
}

describe('HeatmapGrid reading states', () => {
  const sections = [
    section('done', { isRead: true, readAt: 1 }),
    section('done-with-progress', { isRead: true, readAt: 1, scrollProgress: 60 }),
    section('half', { scrollProgress: 40.4 }),
    section('zero', { scrollProgress: 0 }),
    section('fresh'),
  ]

  it('labels started-but-unread sections as in progress with the rounded percent', () => {
    render(<HeatmapGrid sections={sections} onSectionClick={() => {}} />)
    const half = screen.getByRole('button', { name: 'half — In progress (40%), pages 1-5' })
    expect(half.dataset.state).toBe('in-progress')
    expect(half.className).toContain('bg-highlight')
  })

  it('keeps Read for read sections regardless of scroll progress', () => {
    render(<HeatmapGrid sections={sections} onSectionClick={() => {}} />)
    for (const id of ['done', 'done-with-progress']) {
      const btn = screen.getByRole('button', { name: `${id} — Read, pages 1-5` })
      expect(btn.dataset.state).toBe('read')
      expect(btn.className).toContain('bg-primary')
    }
  })

  it('keeps Unread for sections with zero or no scroll progress', () => {
    render(<HeatmapGrid sections={sections} onSectionClick={() => {}} />)
    for (const id of ['zero', 'fresh']) {
      const btn = screen.getByRole('button', { name: `${id} — Unread, pages 1-5` })
      expect(btn.dataset.state).toBe('unread')
      expect(btn.className).not.toContain('bg-highlight')
    }
  })
})

describe('HeatmapGrid keyboard navigation (KAN-446)', () => {
  const many = Array.from({ length: 300 }, (_, i) => section(`s${i}`, i < 10 ? { isRead: true, readAt: 1 } : {}))

  function buttons() {
    return screen.getAllByRole('button')
  }

  it('is a single Tab stop on the first unread section', () => {
    render(<HeatmapGrid sections={many} onSectionClick={() => {}} />)
    const tabbable = buttons().filter(b => b.tabIndex === 0)
    expect(tabbable).toHaveLength(1)
    expect(tabbable[0].dataset.sectionId).toBe('s10')
    expect(screen.getByRole('group').getAttribute('aria-label')).toContain('arrow keys')
  })

  it('falls back to the first square when every section is read', () => {
    render(<HeatmapGrid sections={many.slice(0, 5)} onSectionClick={() => {}} />)
    expect(buttons().filter(b => b.tabIndex === 0).map(b => b.dataset.sectionId)).toEqual(['s0'])
  })

  it('moves focus and the Tab stop with the arrow keys, Home and End', () => {
    render(<HeatmapGrid sections={many} onSectionClick={() => {}} />)
    const all = buttons()
    all[10].focus()
    fireEvent.keyDown(all[10], { key: 'ArrowRight' })
    expect(document.activeElement).toBe(all[11])
    fireEvent.keyDown(all[11], { key: 'ArrowLeft' })
    fireEvent.keyDown(all[10], { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(all[9])
    fireEvent.keyDown(all[9], { key: 'End' })
    expect(document.activeElement).toBe(all[299])
    fireEvent.keyDown(all[299], { key: 'ArrowRight' })
    expect(document.activeElement).toBe(all[299])
    fireEvent.keyDown(all[299], { key: 'Home' })
    expect(document.activeElement).toBe(all[0])
    expect(buttons().filter(b => b.tabIndex === 0)).toEqual([all[0]])
  })

  it('opens the focused section on Enter', () => {
    const onSectionClick = vi.fn()
    render(<HeatmapGrid sections={many} onSectionClick={onSectionClick} />)
    const all = buttons()
    all[10].focus()
    fireEvent.keyDown(all[10], { key: 'ArrowRight' })
    // A native <button> turns Enter into a click; jsdom doesn't, so click the focused square.
    fireEvent.click(document.activeElement!)
    expect(onSectionClick).toHaveBeenCalledWith('s11')
  })

  it('renders no focusable squares without onSectionClick (landing demo)', () => {
    const { container } = render(<HeatmapGrid sections={many.slice(0, 20)} />)
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(container.querySelectorAll('[tabindex]')).toHaveLength(0)
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Reading map: 10 of 20 sections read, 0 in progress')
  })
})
