import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRef } from 'react'
import { act, render } from '@testing-library/react'
import type { NibWord } from '@/lib/nib'

// Stand-in panel: renders the word it was given and the index of the span it
// is anchored to, so a test can see what the real panel would translate and
// where it would sit. Each distinct word mount is one translate request.
const panelWords: string[] = []
vi.mock('@/components/reader/word-info-panel', () => ({
  WordInfoPanel: ({ word, anchorEl }: { word: NibWord; anchorEl: HTMLElement }) => {
    if (panelWords[panelWords.length - 1] !== word.text) panelWords.push(word.text)
    return <div data-testid="panel" data-word={word.text} data-anchor={anchorEl.dataset.wordIndex} />
  },
}))

import { NibTextViewer, type NibTextViewerHandle } from '../nib-text-viewer'
import { NibMarkdownParser } from '@/lib/nib/markdown-parser'
import { NibDocument } from '@/lib/nib/models'

describe('NibTextViewer word panel stays on the word it was opened for (KAN-447)', () => {
  let container: HTMLDivElement

  beforeEach(() => {
    panelWords.length = 0
    container = document.createElement('div')
    document.body.appendChild(container)
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    container.remove()
  })

  const doc = new NibDocument(new NibMarkdownParser().parse('alpha beta gamma delta epsilon. Zeta eta theta.', 'T', 'A'))

  function renderViewer(vimMode: 'normal' | 'sentence' = 'normal') {
    const ref = createRef<NibTextViewerHandle>()
    const scrollRef = { current: container }
    render(<NibTextViewer ref={ref} nibDocument={doc} sectionTitle="S" scrollContainerRef={scrollRef} vimMode={vimMode} />, { container })
    return ref
  }

  const panel = () => container.querySelector<HTMLElement>('[data-testid="panel"]')

  it('w motions after Enter move the cursor but leave the panel on its anchored word', () => {
    const ref = renderViewer()
    act(() => ref.current!.selectWordByIndex(0))
    expect(panel()).toBeNull()
    act(() => ref.current!.confirmSelection())
    expect(panel()?.dataset.word).toBe('alpha')
    expect(panel()?.dataset.anchor).toBe('0')

    act(() => { for (let i = 0; i < 5; i++) ref.current!.selectWordByDelta(1) })
    expect(ref.current!.getVimCursorIndex()).toBe(5)
    expect(ref.current!.getSelectedText()).toBe('Zeta')
    expect(panel()?.dataset.word).toBe('alpha')
    expect(panel()?.dataset.anchor).toBe('0')
    expect(panelWords).toEqual(['alpha'])

    // Enter again re-opens the panel on the cursor word, anchored to it.
    act(() => ref.current!.confirmSelection())
    expect(panel()?.dataset.word).toBe('Zeta')
    expect(panel()?.dataset.anchor).toBe('5')
    expect(panelWords).toEqual(['alpha', 'Zeta'])
  })

  it('sentence motions after Enter leave the panel on its anchored word', () => {
    const ref = renderViewer('sentence')
    act(() => ref.current!.selectSentenceByDelta(0))
    act(() => ref.current!.confirmSelection())
    expect(panel()?.dataset.word).toBe('alpha')

    act(() => ref.current!.selectSentenceByDelta(1))
    expect(ref.current!.getVimCursorIndex()).toBe(5)
    expect(panel()?.dataset.word).toBe('alpha')
    expect(panelWords).toEqual(['alpha'])
  })

  it('a click opens the panel on the clicked word and Escape closes it', () => {
    const ref = renderViewer()
    act(() => container.querySelector<HTMLElement>('[data-word-index="2"]')!.click())
    expect(panel()?.dataset.word).toBe('gamma')
    expect(panel()?.dataset.anchor).toBe('2')

    act(() => ref.current!.selectWordByDelta(1))
    expect(panel()?.dataset.word).toBe('gamma')

    act(() => ref.current!.clearVimSelection())
    expect(panel()).toBeNull()
    // A motion after Escape does not bring the panel back.
    act(() => ref.current!.selectWordByDelta(1))
    expect(panel()).toBeNull()
  })
})
