'use client'

import { useState, useCallback, useRef, useMemo, useEffect, useImperativeHandle, forwardRef } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { NibElementBadge } from '@/components/ui/block-tooltip'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { isTableBlock, TableRenderer } from '@/components/reader/table-renderer'
import { WordInfoPanel } from '@/components/reader/word-info-panel'
import { Skeleton } from '@/components/ui/skeleton'
import type { NibDocument, NibWord, NibParagraph, NibBlockType } from '@/lib/nib'

/** Handle exposed by NibTextViewer for vim-driven selection */
export interface NibTextViewerHandle {
  /** Select a word by delta from current index. delta=0 means "select first visible word" */
  selectWordByDelta: (delta: number) => void
  /** Select a sentence by delta from current sentence */
  selectSentenceByDelta: (delta: number) => void
  /** W: move the word cursor one word in `direction`, treating a run of LaTeX tokens as a single hop */
  selectBigWordByDelta: (direction: number) => void
  /** S: select the first sentence of the next (direction 1) or current/previous (-1) paragraph */
  selectParagraphByDelta: (direction: number) => void
  /** Select all words on the current visual line */
  selectCurrentLine: () => void
  /** Select all words from current cursor to the very last word */
  selectToEnd: () => void
  /** Select all words from current cursor to the very first word */
  selectToStart: () => void
  /** Clear all vim-driven selection */
  clearVimSelection: () => void
  /** Confirm the current selection — show the word info panel */
  confirmSelection: () => void
  /** Move word cursor vertically (to nearest word on line above/below) */
  selectWordVertical: (direction: number) => void
  /** Move sentence cursor vertically to sentence on next/prev line */
  selectSentenceVertical: (direction: number) => void
  /** Move cursor line up/down in normal mode. Returns { cursorLine, totalLines } */
  moveCursorLine: (delta: number) => void
  /** Get current cursor line info */
  getCursorLineInfo: () => { cursorLine: number; totalLines: number }
  /** Get the clean text of whatever is currently selected */
  getSelectedText: () => string
  /** Get the current vim cursor flat word index */
  getVimCursorIndex: () => number
  /** Select a specific word by flat index (for position restore) */
  selectWordByIndex: (index: number) => void
  /** Whether the word at a flat index is (at least partly) inside the scroll viewport */
  isWordInView: (index: number) => boolean
  /**
   * The word at the viewport's vertical middle (falling back to the first
   * visible word), or null when no word is on screen. Middle, not top, because
   * selectWordByIndex restores with block: 'center'.
   */
  getViewportWordIndex: () => number | null
}

/** Callback for when cursor line changes */
export interface CursorLineInfo {
  cursorLine: number
  totalLines: number
  /** Index of the last visual line that contains actual text (words) */
  lastTextLine: number
  /** Y position of each visual line relative to scroll container content top */
  linePositions: number[]
}

interface NibTextViewerProps {
  nibDocument: NibDocument | null
  sectionTitle: string
  /** Whether to show element type indicators (paragraph, header, etc.) */
  showIndicators?: boolean
  /** Called when a word is tapped — parent can use word.getAIContext() for translation */
  onWordSelect?: (word: NibWord) => void
  /** Called when the word is deselected (ESC / close panel) so parent can clear PDF highlight */
  onDeselect?: () => void
  /** Set of word indices currently selected via vim (highlighted) */
  vimSelectedIndices?: Set<number>
  /** The scroll container ref for finding visible words */
  scrollContainerRef?: React.RefObject<HTMLElement | null>
  /** Local book id, recorded on vocab saved from the word panel */
  bookId?: string
  /** Book title for vocab context */
  bookTitle?: string
  /** Called when cursor line changes (for relative line numbers) */
  onCursorLineChange?: (info: CursorLineInfo) => void
  /** Current vim mode — controls info panel behavior */
  vimMode?: 'normal' | 'sentence' | 'visual'
  /**
   * Reading-comfort knobs for reflowable content (EPUBs especially).
   * Not yet exposed in the settings UI — defaults match the original fixed
   * Tailwind classes. Keep these as component props so future settings can
   * plug in without refactoring.
   */
  textSizeClass?: string    // e.g. 'text-base', 'text-lg'
  lineHeightClass?: string  // e.g. 'leading-relaxed', 'leading-loose'
}

/**
 * Renders a contiguous run of LaTeX words as a single KaTeX formula
 * with invisible per-token overlay spans for cursor/selection targeting.
 */
function LatexFormulaRun({
  words,
  flatIndices,
  latexSource,
  selectedWord,
  vimCursorIndex,
  vimSelectedIndices,
  highlightedIndices,
  vimMode,
  onWordClick,
  registerWordSpan,
  display,
}: {
  words: NibWord[]
  flatIndices: number[]
  latexSource: string
  selectedWord: NibWord | null
  vimCursorIndex?: number
  vimSelectedIndices?: Set<number>
  highlightedIndices?: Set<number>
  vimMode?: string
  onWordClick: (word: NibWord, el: HTMLElement) => void
  registerWordSpan: (idx: number, el: HTMLSpanElement | null) => void
  display?: boolean
}) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(latexSource, {
        throwOnError: false,
        displayMode: display ?? false,
      })
    } catch {
      return latexSource
    }
  }, [latexSource, display])

  return (
    <span className={`nib-latex-group relative inline-block align-middle ${display ? 'block text-center my-4 text-xl' : ''}`}>
      {/* KaTeX visual output */}
      <span dangerouslySetInnerHTML={{ __html: html }} className="pointer-events-none" />
      {/* Invisible token hit targets overlaid on top */}
      <span className="absolute inset-0 flex items-stretch" style={{ zIndex: 1 }}>
        {words.map((word, i) => {
          const idx = flatIndices[i]
          const isCursor = vimMode === 'normal' && vimCursorIndex === idx
          const isVimSelected = vimSelectedIndices?.has(idx)
          const isHighlighted = highlightedIndices?.has(idx)
          return (
            <span
              key={i}
              ref={el => registerWordSpan(idx, el)}
              data-word-index={idx}
              className={`flex-1 cursor-pointer transition-colors ${
                isCursor ? 'bg-yellow-400/40 rounded' :
                isVimSelected ? 'bg-blue-500/25' :
                isHighlighted ? 'bg-amber-500/20' :
                'hover:bg-primary/10'
              }`}
              style={{ pointerEvents: 'auto' }}
              onClick={(e) => {
                e.stopPropagation()
                onWordClick(word, e.currentTarget)
              }}
            />
          )
        })}
      </span>
    </span>
  )
}

/**
 * Renders a paragraph with word-level interactivity.
 * LaTeX formula tokens are rendered via KaTeX with per-token cursor targeting.
 */
function ParagraphRenderer({
  para, pageNumber, selectedWord, onWordClick, flatIndexStart, registerWordSpan, vimSelectedIndices, highlightedIndices, showIndicators, vimCursorIndex, vimMode,
  textSizeClass = 'text-base', lineHeightClass = 'leading-relaxed',
}: {
  para: any
  pageNumber: number
  selectedWord: NibWord | null
  onWordClick: (word: NibWord, el: HTMLElement) => void
  flatIndexStart: number
  registerWordSpan: (flatIndex: number, el: HTMLSpanElement | null) => void
  vimSelectedIndices?: Set<number>
  highlightedIndices?: Set<number>
  showIndicators?: boolean
  /** Current vim cursor flat index (for block cursor in normal mode) */
  vimCursorIndex?: number
  /** Current vim mode */
  vimMode?: string
  /** Tailwind class for body text size (future EPUB font-size setting) */
  textSizeClass?: string
  /** Tailwind class for body line-height (future EPUB line-spacing setting) */
  lineHeightClass?: string
}) {
  // Build the full paragraph text and check for special content
  const fullText = para.sentences.map((s: any) => s.text).join(' ')
  const hasTableContent = isTableBlock(fullText)

  // Table rendering
  if (hasTableContent) {
    return <TableRenderer text={fullText} />
  }

  // Check if this is a display-mode LaTeX paragraph
  const isDisplayLatex = para.blockType === 'latex-display'

  // Standard word-by-word rendering with LaTeX run grouping
  let wordCounter = flatIndexStart
  return (
    <p className={`${lineHeightClass} ${textSizeClass} ${isDisplayLatex ? 'text-center my-4' : ''}`}>
      {para.sentences.map((sentence: any, sIdx: number) => {
        // Group sentence words into runs of [regular] and [latex]
        type Run = { type: 'text' | 'latex'; words: NibWord[]; startFlatIdx: number; latexSource?: string }
        const runs: Run[] = []
        let currentRun: Run | null = null
        const sentenceStartIdx = wordCounter

        sentence.words.forEach((word: NibWord, wIdx: number) => {
          const flatIdx = sentenceStartIdx + wIdx
          if (word.isLatex) {
            if (currentRun?.type === 'latex' && currentRun.latexSource === word.latexSource) {
              currentRun.words.push(word)
            } else {
              if (currentRun) runs.push(currentRun)
              currentRun = { type: 'latex', words: [word], startFlatIdx: flatIdx, latexSource: word.latexSource }
            }
          } else {
            if (currentRun?.type === 'text') {
              currentRun.words.push(word)
            } else {
              if (currentRun) runs.push(currentRun)
              currentRun = { type: 'text', words: [word], startFlatIdx: flatIdx }
            }
          }
        })
        if (currentRun) runs.push(currentRun)

        // Advance wordCounter past this sentence
        wordCounter += sentence.words.length

        return (
          <span key={`s${sIdx}`} className="relative">
            {runs.map((run, rIdx) => {
              if (run.type === 'latex' && run.latexSource) {
                const flatIndices = run.words.map((_, i) => run.startFlatIdx + i)
                return (
                  <LatexFormulaRun
                    key={`r${rIdx}`}
                    words={run.words}
                    flatIndices={flatIndices}
                    latexSource={run.latexSource}
                    selectedWord={selectedWord}
                    vimCursorIndex={vimCursorIndex}
                    vimSelectedIndices={vimSelectedIndices}
                    highlightedIndices={highlightedIndices}
                    vimMode={vimMode}
                    onWordClick={onWordClick}
                    registerWordSpan={registerWordSpan}
                    display={isDisplayLatex}
                  />
                )
              }

              // Image word — render as inline image with vim cursor support
              if (run.words.length === 1 && run.words[0].imageUrl) {
                const word = run.words[0]
                const flatIdx = run.startFlatIdx
                const isImgCursor = vimMode === 'normal' && vimCursorIndex === flatIdx
                const isImgSelected = vimSelectedIndices?.has(flatIdx)
                const isImgHighlighted = highlightedIndices?.has(flatIdx)
                return (
                  <span
                    key={`r${rIdx}`}
                    ref={el => registerWordSpan(flatIdx, el as any)}
                    data-word-index={flatIdx}
                    className={`block my-4 rounded-md cursor-pointer transition-all ${
                      isImgCursor ? 'ring-2 ring-yellow-400 bg-yellow-400/10' :
                      isImgSelected || isImgHighlighted ? 'ring-2 ring-blue-400 bg-blue-500/10' :
                      'hover:ring-1 hover:ring-primary/30'
                    }`}
                    onClick={(e) => onWordClick(word, e.currentTarget as any)}
                  >
                    <img
                      src={word.imageUrl}
                      alt={word.text}
                      className="max-w-full rounded-md"
                    />
                  </span>
                )
              }

              // Regular text run — render each word individually
              return run.words.map((word, wIdx) => {
                const flatIdx = run.startFlatIdx + wIdx
                const isVimSelected = vimSelectedIndices?.has(flatIdx)
                const isHighlighted = highlightedIndices?.has(flatIdx)
                const isBlockCursor = vimMode === 'normal' && vimCursorIndex === flatIdx && selectedWord != null
                const wordSpan = (
                  <span
                    ref={(el) => registerWordSpan(flatIdx, el)}
                    data-word-index={flatIdx}
                    className={`cursor-pointer rounded px-px transition-colors hover:bg-primary/10 ${
                      selectedWord === word && !isBlockCursor ? 'bg-primary/20 underline decoration-primary' : ''
                    }${isVimSelected ? ' bg-blue-500/25 ring-1 ring-blue-400/50' : ''}${isHighlighted ? ' bg-amber-500/20 ring-1 ring-amber-400/40' : ''}${word.bold ? ' font-bold' : ''}${word.italic ? ' italic' : ''}`}
                    style={isBlockCursor ? {
                      backgroundColor: 'rgba(250, 204, 21, 0.7)',
                      color: '#000',
                      borderRadius: '2px',
                      boxShadow: '0 0 0 1px rgba(250, 204, 21, 0.9)',
                    } : undefined}
                    onClick={(e) => onWordClick(word, e.currentTarget)}
                  >
                    {word.text}
                  </span>
                )
                return (
                  <span key={`w${run.startFlatIdx + wIdx}`}>
                    {showIndicators ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          {wordSpan}
                        </TooltipTrigger>
                        <TooltipContent
                          side="top"
                          className="bg-background/80 backdrop-blur-xl border border-border/50 rounded-lg shadow-lg shadow-black/10 max-w-sm px-3 py-2"
                        >
                          <p className="font-medium text-sm">{word.text}</p>
                          <p className="text-muted-foreground text-xs mt-1">{sentence.text}</p>
                        </TooltipContent>
                      </Tooltip>
                    ) : wordSpan}
                    {wIdx < run.words.length - 1 ? ' ' : ''}
                  </span>
                )
              })
            })}
            {' '}
          </span>
        )
      })}
    </p>
  )
}

/**
 * Renders a NibDocument with word-level interactivity.
 * Each word is clickable and shows its sentence context on hover.
 * Headers, footnotes, and body paragraphs are visually separated.
 * Element type indicators can be toggled on/off for testing/debugging.
 */

/** Skeleton placeholder shown while text is being parsed */
const SKELETON_LINE_WIDTHS = ['w-full', 'w-11/12', 'w-4/5', 'w-full', 'w-3/4', 'w-11/12', 'w-full', 'w-2/3']

export function NibTextViewerSkeleton() {
  return (
    <div className="p-6 space-y-6" aria-busy="true" aria-label="Loading text content">
      {/* Title skeleton */}
      <Skeleton className="h-7 w-48 mb-4" />
      {/* Paragraph skeletons — 3 groups with varying line widths */}
      {[0, 1, 2].map((group) => (
        <div key={group} className="space-y-3">
          {SKELETON_LINE_WIDTHS.map((w, i) => (
            <Skeleton key={i} className={`h-4 ${w}`} />
          ))}
        </div>
      ))}
    </div>
  )
}

export const NibTextViewer = forwardRef<NibTextViewerHandle, NibTextViewerProps>(function NibTextViewer(
  {
    nibDocument,
    sectionTitle,
    showIndicators = false,
    onWordSelect,
    onDeselect,
    vimSelectedIndices,
    scrollContainerRef,
    bookId,
    bookTitle,
    onCursorLineChange,
    vimMode = 'normal',
    // Reading-comfort defaults match the prior hard-coded Tailwind classes.
    // Future settings UI (e.g. EPUB font-size slider) can pass different values.
    textSizeClass = 'text-base',
    lineHeightClass = 'leading-relaxed',
  },
  ref
) {
  const [selectedWord, setSelectedWord] = useState<NibWord | null>(null)
  const [wordAnchorEl, setWordAnchorEl] = useState<HTMLElement | null>(null)
  // The word the info panel was opened for (Enter or click). Kept apart from
  // selectedWord, which follows the vim cursor, so a motion with the panel open
  // doesn't re-point it at a word it isn't anchored to and re-translate on
  // every keypress (KAN-447). Matches the PDF view's panelSel.
  const [panelWord, setPanelWord] = useState<NibWord | null>(null)
  const wordSpanRefs = useRef<Map<number, HTMLSpanElement>>(new Map())
  // Set of flat word indices that are highlighted (sentence selection, line selection, etc.)
  const [highlightedIndices, setHighlightedIndices] = useState<Set<number>>(new Set())

  // Build flat word list from nibDocument for vim-driven selection
  const allWords = useMemo(() => {
    if (!nibDocument) return [] as NibWord[]
    const words: NibWord[] = []
    for (const page of nibDocument.pages) {
      for (const para of page.paragraphs) {
        for (const word of para.allWords) {
          words.push(word)
        }
      }
    }
    return words
  }, [nibDocument])

  // Reverse map: word object identity -> flat index in allWords.
  // Lets hot-path lookups (sentence nav, word click) resolve a word's flat
  // index in O(1) instead of a linear scan of allWords. Keyed on allWords,
  // which is itself keyed on nibDocument, so it rebuilds only when the doc does.
  const wordIndexMap = useMemo(() => {
    const map = new Map<NibWord, number>()
    for (let i = 0; i < allWords.length; i++) {
      map.set(allWords[i], i)
    }
    return map
  }, [allWords])

  // Build flat sentence list; `paragraph` is the owning paragraph (S compares identity)
  const allSentences = useMemo(() => {
    if (!nibDocument) return [] as { text: string; words: NibWord[]; paragraph: NibParagraph }[]
    const sentences: { text: string; words: NibWord[]; paragraph: NibParagraph }[] = []
    for (const page of nibDocument.pages) {
      for (const para of page.paragraphs) {
        for (const sent of para.sentences) {
          sentences.push({ text: sent.text, words: sent.words, paragraph: para })
        }
      }
    }
    return sentences
  }, [nibDocument])

  // Current vim cursor index (ref for imperative, state for rendering block cursor)
  const vimCursorRef = useRef(0)
  const [vimCursorIndex, setVimCursorIndex] = useState(0)
  const vimSentenceCursorRef = useRef(0)

  // Helper to update vim cursor both ref and state
  const setVimCursor = useCallback((idx: number) => {
    vimCursorRef.current = idx
    setVimCursorIndex(idx)
  }, [])

  // Visual-mode anchor (flat index); null outside visual mode. Mirrors
  // PdfTextCursor.setMode: entering visual anchors at the cursor, leaving drops it.
  const visualAnchorRef = useRef<number | null>(null)
  const vimModeRef = useRef(vimMode)
  useEffect(() => {
    const prev = vimModeRef.current
    vimModeRef.current = vimMode
    if (vimMode !== 'visual') {
      visualAnchorRef.current = null
    } else if (prev !== 'visual' && visualAnchorRef.current === null) {
      visualAnchorRef.current = vimCursorRef.current
    }
  }, [vimMode])

  /**
   * After a word motion: in visual mode the highlight becomes the inclusive
   * anchor..cursor range; otherwise it is cleared (a plain motion in normal
   * mode deselects a sentence).
   */
  const highlightFromAnchor = useCallback((cursor: number) => {
    const anchor = visualAnchorRef.current
    if (vimModeRef.current !== 'visual' || anchor === null) {
      setHighlightedIndices(new Set())
      return
    }
    const indices = new Set<number>()
    for (let i = Math.min(anchor, cursor); i <= Math.max(anchor, cursor); i++) indices.add(i)
    setHighlightedIndices(indices)
  }, [])

  // Cursor line tracking for normal mode j/k
  const cursorLineRef = useRef(0)

  const LINE_HEIGHT = 24 // standard line height for visual line grid

  /**
   * Compute visual lines covering the FULL content height.
   * Creates evenly-spaced lines (every LINE_HEIGHT px) from top to bottom,
   * including blank areas (paragraph gaps, before/after headers, images).
   * Each line records which word indices fall on it.
   */
  const computeVisualLines = useCallback((): { y: number; wordIndices: number[] }[] => {
    const container = scrollContainerRef?.current
    if (!container) return []

    const contentHeight = container.scrollHeight
    if (contentHeight === 0) return []

    const containerRect = container.getBoundingClientRect()
    const scrollTop = container.scrollTop

    // Build a map of which word belongs at which Y position
    const wordYMap: { index: number; y: number }[] = []
    for (let i = 0; i < allWords.length; i++) {
      const span = wordSpanRefs.current.get(i)
      if (!span) continue
      const rect = span.getBoundingClientRect()
      // Absolute Y within the scroll content
      const absY = rect.top - containerRect.top + scrollTop
      wordYMap.push({ index: i, y: absY })
    }

    // Create evenly-spaced lines covering the full content
    const totalLines = Math.max(1, Math.ceil(contentHeight / LINE_HEIGHT))
    const lines: { y: number; wordIndices: number[] }[] = []

    for (let lineIdx = 0; lineIdx < totalLines; lineIdx++) {
      const lineY = lineIdx * LINE_HEIGHT
      const lineBottom = lineY + LINE_HEIGHT
      // Find words whose Y position falls within this line
      const indices: number[] = []
      for (const { index, y } of wordYMap) {
        if (y >= lineY && y < lineBottom) {
          indices.push(index)
        }
      }
      lines.push({ y: lineY, wordIndices: indices })
    }

    return lines
  }, [allWords, scrollContainerRef])

  // Register a word span element for a given flat index
  const registerWordSpan = useCallback((flatIndex: number, el: HTMLSpanElement | null) => {
    if (el) {
      wordSpanRefs.current.set(flatIndex, el)
    } else {
      wordSpanRefs.current.delete(flatIndex)
    }
  }, [])

  /** Find the last visual line that has actual words (not blank) */
  const findLastTextLine = useCallback((lines: { y: number; wordIndices: number[] }[]): number => {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].wordIndices.length > 0) return i
    }
    return 0
  }, [])

  /** Build the CursorLineInfo payload from lines and a cursor position */
  const buildLineInfo = useCallback((cursorLine: number, lines: { y: number; wordIndices: number[] }[]): CursorLineInfo => ({
    cursorLine,
    totalLines: lines.length,
    lastTextLine: findLastTextLine(lines),
    linePositions: lines.map(l => l.y),
  }), [findLastTextLine])

  /**
   * Find which visual line a word index belongs to, update cursorLineRef,
   * and report via onCursorLineChange (so RelativeLineNumbers stays in sync).
   */
  const reportCursorLineForWord = useCallback((wordIndex: number) => {
    const lines = computeVisualLines()
    if (lines.length === 0) return
    for (let li = 0; li < lines.length; li++) {
      if (lines[li].wordIndices.includes(wordIndex)) {
        cursorLineRef.current = li
        onCursorLineChange?.(buildLineInfo(li, lines))
        return
      }
    }
  }, [computeVisualLines, onCursorLineChange, buildLineInfo])

  // Find the first visible word in the scroll container
  const findFirstVisibleWordIndex = useCallback((): number => {
    const container = scrollContainerRef?.current
    if (!container) return 0
    const containerRect = container.getBoundingClientRect()
    // Iterate word spans to find first one within viewport
    for (let i = 0; i < allWords.length; i++) {
      const span = wordSpanRefs.current.get(i)
      if (span) {
        const rect = span.getBoundingClientRect()
        if (rect.top >= containerRect.top && rect.top < containerRect.bottom) {
          return i
        }
      }
    }
    return 0
  }, [allWords, scrollContainerRef])

  /** Move the word cursor to a flat index (already clamped) and select that word. */
  const moveWordCursorTo = useCallback((idx: number) => {
    setVimCursor(idx)
    const word = allWords[idx]
    if (word) {
      // Just highlight the word — do NOT show info panel
      setSelectedWord(word)
      highlightFromAnchor(idx)
      const span = wordSpanRefs.current.get(idx)
      if (span) {
        span.scrollIntoView({ behavior: 'instant', block: 'nearest' })
      }
      // Sync cursor line with selected word
      reportCursorLineForWord(idx)
      // Notify parent (for side-by-side PDF sync)
      onWordSelect?.(word)
    }
  }, [allWords, setVimCursor, highlightFromAnchor, reportCursorLineForWord, onWordSelect])

  /** Move the sentence cursor to a sentence index (already clamped) and highlight the whole sentence. */
  const selectSentenceAt = useCallback((sentIdx: number) => {
    vimSentenceCursorRef.current = sentIdx
    const sent = allSentences[sentIdx]
    if (sent && sent.words.length > 0) {
      const firstWord = sent.words[0]
      setSelectedWord(firstWord)

      // Highlight ALL words in the sentence
      const indices = new Set<number>()
      for (const w of sent.words) {
        const idx = wordIndexMap.get(w)
        if (idx !== undefined) indices.add(idx)
      }
      setHighlightedIndices(indices)

      // Move vim cursor to first word of sentence
      const flatIdx = wordIndexMap.get(firstWord) ?? 0
      setVimCursor(flatIdx)
      const span = wordSpanRefs.current.get(flatIdx)
      if (span) {
        span.scrollIntoView({ behavior: 'instant', block: 'nearest' })
      }
      // Sync cursor line with first word of sentence
      reportCursorLineForWord(flatIdx)
      // Notify parent (for side-by-side PDF sync)
      onWordSelect?.(firstWord)
    }
  }, [allSentences, wordIndexMap, setVimCursor, reportCursorLineForWord, onWordSelect])

  // Expose imperative handle for vim engine
  useImperativeHandle(ref, () => ({
    selectWordByDelta(delta: number) {
      if (allWords.length === 0) return
      if (delta === 0) {
        // Select first visible word
        moveWordCursorTo(findFirstVisibleWordIndex())
      } else {
        moveWordCursorTo(Math.max(0, Math.min(allWords.length - 1, vimCursorRef.current + delta)))
      }
    },
    selectBigWordByDelta(direction: number) {
      if (allWords.length === 0 || direction === 0) return
      // Step past the cursor, then past any run of LaTeX tokens, so a whole
      // inline formula ($\frac{a}{b}$ is several tokens) is one hop. No
      // non-LaTeX word in that direction: stay put rather than land mid-formula.
      const step = direction > 0 ? 1 : -1
      let i = vimCursorRef.current + step
      while (i >= 0 && i < allWords.length && allWords[i].isLatex) i += step
      if (i < 0 || i >= allWords.length) return
      moveWordCursorTo(i)
    },
    selectSentenceByDelta(delta: number) {
      if (allSentences.length === 0) return
      if (delta === 0) {
        const visIdx = findFirstVisibleWordIndex()
        let cumWords = 0
        for (let i = 0; i < allSentences.length; i++) {
          cumWords += allSentences[i].words.length
          if (cumWords > visIdx) {
            selectSentenceAt(i)
            return
          }
        }
        selectSentenceAt(vimSentenceCursorRef.current)
      } else {
        selectSentenceAt(Math.max(0, Math.min(allSentences.length - 1, vimSentenceCursorRef.current + delta)))
      }
    },
    selectParagraphByDelta(direction: number) {
      if (allSentences.length === 0 || direction === 0) return
      // First sentence of the next/previous paragraph. A display equation is
      // its own paragraph, so it is a stop too. Backward from mid-paragraph
      // goes to the start of the current paragraph, like vim's {.
      const cur = Math.max(0, Math.min(allSentences.length - 1, vimSentenceCursorRef.current))
      const paraOf = (i: number) => allSentences[i].paragraph
      let i = cur
      if (direction > 0) {
        while (i < allSentences.length && paraOf(i) === paraOf(cur)) i++
        if (i >= allSentences.length) return
      } else {
        if (i > 0 && paraOf(i - 1) === paraOf(cur)) {
          while (i > 0 && paraOf(i - 1) === paraOf(cur)) i--
        } else {
          if (i === 0) return
          i--
          while (i > 0 && paraOf(i - 1) === paraOf(i)) i--
        }
      }
      selectSentenceAt(i)
    },
    selectCurrentLine() {
      // Find all words on the same visual line as the cursor and highlight them
      const lines = computeVisualLines()
      if (lines.length === 0) return

      let curLine = cursorLineRef.current
      if (curLine < 0 || curLine >= lines.length) curLine = 0

      // If current line has no words, find nearest line with words
      let lineWordIndices = lines[curLine].wordIndices
      if (lineWordIndices.length === 0) {
        // Search outward from cursor line
        for (let offset = 1; offset < lines.length; offset++) {
          if (curLine + offset < lines.length && lines[curLine + offset].wordIndices.length > 0) {
            curLine = curLine + offset
            lineWordIndices = lines[curLine].wordIndices
            break
          }
          if (curLine - offset >= 0 && lines[curLine - offset].wordIndices.length > 0) {
            curLine = curLine - offset
            lineWordIndices = lines[curLine].wordIndices
            break
          }
        }
      }
      if (lineWordIndices.length === 0) return

      // Update cursor line
      cursorLineRef.current = curLine

      // Highlight all words on this line
      setHighlightedIndices(new Set(lineWordIndices))
      // Set selectedWord to first word on the line and move vim cursor there
      const firstIdx = lineWordIndices[0]
      setVimCursor(firstIdx)
      // `V` enters visual mode and selects the line in the same keypress, so
      // vimMode has not re-rendered yet. Anchor at the line start so the next
      // l/j extends from there (PdfTextCursor.selectCurrentLine does the same).
      visualAnchorRef.current = firstIdx
      const word = allWords[firstIdx]
      if (word) setSelectedWord(word)

      // Report cursor line change
      onCursorLineChange?.(buildLineInfo(curLine, lines))
    },
    selectToEnd() {
      // Select all words from current cursor position to the last word
      if (allWords.length === 0) return
      const startIdx = Math.min(vimCursorRef.current, allWords.length - 1)
      const indices = new Set<number>()
      // Include any currently highlighted indices (from prior selection)
      highlightedIndices.forEach(i => indices.add(i))
      for (let i = startIdx; i < allWords.length; i++) {
        indices.add(i)
      }
      setHighlightedIndices(indices)
      // Move cursor to last word
      setVimCursor(allWords.length - 1)
      const lastWord = allWords[allWords.length - 1]
      if (lastWord) setSelectedWord(lastWord)
      // Scroll to bottom
      const lastSpan = wordSpanRefs.current.get(allWords.length - 1)
      if (lastSpan) lastSpan.scrollIntoView({ behavior: 'instant', block: 'nearest' })
      // Update cursor line to last line
      const lines = computeVisualLines()
      if (lines.length > 0) {
        cursorLineRef.current = lines.length - 1
        onCursorLineChange?.(buildLineInfo(lines.length - 1, lines))
      }
    },
    selectToStart() {
      // Select all words from current cursor position to the first word
      if (allWords.length === 0) return
      const endIdx = Math.max(vimCursorRef.current, 0)
      const indices = new Set<number>()
      // Include any currently highlighted indices (from prior selection)
      highlightedIndices.forEach(i => indices.add(i))
      for (let i = 0; i <= endIdx; i++) {
        indices.add(i)
      }
      setHighlightedIndices(indices)
      // Move cursor to first word
      setVimCursor(0)
      const firstWord = allWords[0]
      if (firstWord) setSelectedWord(firstWord)
      // Scroll to top
      const firstSpan = wordSpanRefs.current.get(0)
      if (firstSpan) firstSpan.scrollIntoView({ behavior: 'instant', block: 'nearest' })
      // Update cursor line to first line
      const lines = computeVisualLines()
      if (lines.length > 0) {
        cursorLineRef.current = 0
        onCursorLineChange?.(buildLineInfo(0, lines))
      }
    },
    clearVimSelection() {
      // Close info panel, clear highlights, deselect word, and notify parent
      setWordAnchorEl(null)
      setPanelWord(null)
      setSelectedWord(null)
      setHighlightedIndices(new Set())
      visualAnchorRef.current = null
      onDeselect?.()
    },
    confirmSelection() {
      // Show the word info panel for the currently selected word
      const word = allWords[vimCursorRef.current]
      if (!word) return
      setSelectedWord(word)
      const span = wordSpanRefs.current.get(vimCursorRef.current)
      if (span) {
        setWordAnchorEl(span)
        setPanelWord(word)
      }
      onWordSelect?.(word)
    },
    selectWordVertical(direction: number) {
      // Move word cursor to the nearest word on the line above (direction=-1) or below (direction=1)
      if (allWords.length === 0) return

      const currentSpan = wordSpanRefs.current.get(vimCursorRef.current)
      const lines = computeVisualLines()

      // If we have a current word, try to find the nearest word on the next line
      if (currentSpan) {
        const currentRect = currentSpan.getBoundingClientRect()
        const currentCenterX = currentRect.left + currentRect.width / 2
        const currentCenterY = currentRect.top + currentRect.height / 2

        let bestIndex = -1
        let bestDistance = Infinity

        for (let i = 0; i < allWords.length; i++) {
          if (i === vimCursorRef.current) continue
          const span = wordSpanRefs.current.get(i)
          if (!span) continue

          const rect = span.getBoundingClientRect()
          const centerY = rect.top + rect.height / 2

          const lineThreshold = currentRect.height * 0.4
          if (direction > 0 && centerY <= currentCenterY + lineThreshold) continue
          if (direction < 0 && centerY >= currentCenterY - lineThreshold) continue

          const verticalDist = Math.abs(centerY - currentCenterY)
          const horizontalDist = Math.abs((rect.left + rect.width / 2) - currentCenterX)
          const distance = verticalDist * 3 + horizontalDist

          if (distance < bestDistance) {
            bestDistance = distance
            bestIndex = i
          }
        }

        if (bestIndex >= 0) {
          setVimCursor(bestIndex)
          if (vimModeRef.current === 'visual') highlightFromAnchor(bestIndex)
          const word = allWords[bestIndex]
          if (word) {
            setSelectedWord(word)
            const span = wordSpanRefs.current.get(bestIndex)
            if (span) {
              span.scrollIntoView({ behavior: 'instant', block: 'nearest' })
            }
            reportCursorLineForWord(bestIndex)
            // Notify parent (for side-by-side PDF sync)
            onWordSelect?.(word)
          }
          return
        }
      }

      // No word found in direction — move cursor line into blank area beyond text
      if (lines.length === 0) return
      const newLine = Math.max(0, Math.min(lines.length - 1, cursorLineRef.current + direction))
      if (newLine === cursorLineRef.current) return // already at absolute edge
      cursorLineRef.current = newLine

      // If the new line has words, snap to the first word on it
      const line = lines[newLine]
      if (line && line.wordIndices.length > 0) {
        const idx = line.wordIndices[0]
        setVimCursor(idx)
        if (vimModeRef.current === 'visual') highlightFromAnchor(idx)
        const word = allWords[idx]
        if (word) {
          setSelectedWord(word)
          onWordSelect?.(word)
        }
        const span = wordSpanRefs.current.get(idx)
        if (span) span.scrollIntoView({ behavior: 'instant', block: 'nearest' })
      } else {
        // Blank line — clear word selection, just move the cursor line indicator
        setSelectedWord(null)
        // Scroll to keep cursor line visible
        const container = scrollContainerRef?.current
        if (container) {
          const lineY = line.y
          const st = container.scrollTop
          const vh = container.clientHeight
          if (lineY < st || lineY > st + vh - LINE_HEIGHT) {
            container.scrollTo({ top: Math.max(0, lineY - vh / 2), behavior: 'instant' })
          }
        }
      }

      onCursorLineChange?.(buildLineInfo(newLine, lines))
    },
    selectSentenceVertical(direction: number) {
      // Move to the sentence whose first word is on the nearest line above/below
      if (allSentences.length === 0) return

      // Get Y of the first word of current sentence
      const curSent = allSentences[vimSentenceCursorRef.current]
      if (!curSent || curSent.words.length === 0) return

      // Find flat index of the first word of the current sentence
      const curFirstIdx = wordIndexMap.get(curSent.words[0]) ?? 0
      const currentSpan = wordSpanRefs.current.get(curFirstIdx)
      if (!currentSpan) return

      const currentRect = currentSpan.getBoundingClientRect()
      const currentCenterY = currentRect.top + currentRect.height / 2

      // Find the sentence whose first word is on a different line in the correct direction
      let bestSentIdx = -1
      let bestDist = Infinity

      for (let si = 0; si < allSentences.length; si++) {
        if (si === vimSentenceCursorRef.current) continue
        const sent = allSentences[si]
        if (sent.words.length === 0) continue

        // Find flat index of first word
        const firstIdx = wordIndexMap.get(sent.words[0]) ?? -1
        if (firstIdx < 0) continue

        const span = wordSpanRefs.current.get(firstIdx)
        if (!span) continue

        const rect = span.getBoundingClientRect()
        const centerY = rect.top + rect.height / 2

        // Must be in the correct direction
        const lineThreshold = currentRect.height * 0.4
        if (direction > 0 && centerY <= currentCenterY + lineThreshold) continue
        if (direction < 0 && centerY >= currentCenterY - lineThreshold) continue

        const dist = Math.abs(centerY - currentCenterY)
        if (dist < bestDist) {
          bestDist = dist
          bestSentIdx = si
        }
      }

      if (bestSentIdx >= 0) {
        vimSentenceCursorRef.current = bestSentIdx
        const sent = allSentences[bestSentIdx]
        const firstWord = sent.words[0]
        setSelectedWord(firstWord)

        // Highlight ALL words in the sentence
        const indices = new Set<number>()
        for (const w of sent.words) {
          const idx = wordIndexMap.get(w)
          if (idx !== undefined) indices.add(idx)
        }
        setHighlightedIndices(indices)

        // Find flat index of first word and sync cursor
        const flatIdx = wordIndexMap.get(firstWord) ?? 0
        setVimCursor(flatIdx)
        const span = wordSpanRefs.current.get(flatIdx)
        if (span) {
          span.scrollIntoView({ behavior: 'instant', block: 'nearest' })
        }
        reportCursorLineForWord(flatIdx)
        // Notify parent (for side-by-side PDF sync)
        onWordSelect?.(firstWord)
      }
    },
    moveCursorLine(delta: number) {
      const lines = computeVisualLines()
      if (lines.length === 0) return

      // Move cursor line
      const newLine = Math.max(0, Math.min(lines.length - 1, cursorLineRef.current + delta))
      cursorLineRef.current = newLine

      // Move vim cursor to the first word on the new line (for block cursor rendering)
      const line = lines[newLine]
      if (line && line.wordIndices.length > 0) {
        setVimCursor(line.wordIndices[0])
        // Also set selectedWord so block cursor can render
        const word = allWords[line.wordIndices[0]]
        if (word) setSelectedWord(word)
        // Scroll the line into view if needed
        const firstSpan = wordSpanRefs.current.get(line.wordIndices[0])
        if (firstSpan) {
          const container = scrollContainerRef?.current
          if (container) {
            const spanRect = firstSpan.getBoundingClientRect()
            const containerRect = container.getBoundingClientRect()
            if (spanRect.top < containerRect.top || spanRect.bottom > containerRect.bottom) {
              firstSpan.scrollIntoView({ behavior: 'instant', block: 'nearest' })
            }
          }
        }
      }

      // Report cursor line change
      onCursorLineChange?.(buildLineInfo(newLine, lines))
    },
    getCursorLineInfo() {
      const lines = computeVisualLines()
      return buildLineInfo(cursorLineRef.current, lines)
    },
    getSelectedText(): string {
      // If we have highlighted indices (sentence/visual/line selection), use those
      if (highlightedIndices.size > 0) {
        // Get sorted indices and build clean text
        const sorted = Array.from(highlightedIndices).sort((a, b) => a - b)
        return sorted.map(i => allWords[i]?.text ?? '').filter(Boolean).join(' ')
      }
      // Otherwise use the single selected word (normal mode cursor)
      if (selectedWord) {
        return selectedWord.text
      }
      return ''
    },
    getVimCursorIndex(): number {
      return vimCursorRef.current
    },
    selectWordByIndex(index: number) {
      if (allWords.length === 0) return
      const clampedIdx = Math.max(0, Math.min(allWords.length - 1, index))
      setVimCursor(clampedIdx)
      const word = allWords[clampedIdx]
      if (word) {
        setSelectedWord(word)
        setHighlightedIndices(new Set())
        const span = wordSpanRefs.current.get(clampedIdx)
        if (span) {
          span.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
        reportCursorLineForWord(clampedIdx)
        onWordSelect?.(word)
      }
    },
    isWordInView(index: number): boolean {
      const container = scrollContainerRef?.current
      const span = wordSpanRefs.current.get(index)
      if (!container || !span) return false
      const containerRect = container.getBoundingClientRect()
      const rect = span.getBoundingClientRect()
      return rect.bottom > containerRect.top && rect.top < containerRect.bottom
    },
    getViewportWordIndex(): number | null {
      const container = scrollContainerRef?.current
      if (!container) return null
      const containerRect = container.getBoundingClientRect()
      const midY = containerRect.top + containerRect.height / 2
      let firstVisible: number | null = null
      for (let i = 0; i < allWords.length; i++) {
        const span = wordSpanRefs.current.get(i)
        if (!span) continue
        const rect = span.getBoundingClientRect()
        if (rect.bottom <= containerRect.top || rect.top >= containerRect.bottom) continue
        if (firstVisible === null) firstVisible = i
        if (rect.bottom > midY) return i
      }
      return firstVisible
    },
  }), [allWords, wordIndexMap, allSentences, findFirstVisibleWordIndex, onWordSelect, onDeselect, computeVisualLines, onCursorLineChange, scrollContainerRef, reportCursorLineForWord, highlightedIndices, setVimCursor, buildLineInfo, selectedWord, highlightFromAnchor, moveWordCursorTo, selectSentenceAt])

  // Recompute lines and report to parent
  const reportLines = useCallback(() => {
    if (!onCursorLineChange || allWords.length === 0) return
    const lines = computeVisualLines()
    if (lines.length > 0) {
      onCursorLineChange(buildLineInfo(cursorLineRef.current, lines))
    }
  }, [allWords, computeVisualLines, onCursorLineChange, buildLineInfo])

  // Report initial line count after content renders
  useEffect(() => {
    if (!onCursorLineChange || allWords.length === 0) return
    // Delay slightly to ensure DOM has rendered word spans
    const timer = setTimeout(reportLines, 200)
    return () => clearTimeout(timer)
  }, [allWords.length, reportLines, onCursorLineChange])

  // Recompute visual lines when the container resizes (responsive text reflow)
  useEffect(() => {
    const container = scrollContainerRef?.current
    if (!container || allWords.length === 0) return

    let rafId: number | null = null
    const observer = new ResizeObserver(() => {
      // Debounce via rAF to avoid thrashing during smooth resize
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        reportLines()
        rafId = null
      })
    })
    observer.observe(container)

    return () => {
      observer.disconnect()
      if (rafId) cancelAnimationFrame(rafId)
    }
  }, [scrollContainerRef, allWords.length, reportLines])

  const handleWordClick = useCallback((word: NibWord, el: HTMLElement) => {
    setSelectedWord(word)
    setWordAnchorEl(el)
    setPanelWord(word)
    // Update vim cursor to match clicked word
    const idx = wordIndexMap.get(word)
    if (idx !== undefined) setVimCursor(idx)
    onWordSelect?.(word)
  }, [onWordSelect, wordIndexMap, setVimCursor])

  const handleClosePanel = useCallback(() => {
    setSelectedWord(null)
    setWordAnchorEl(null)
    setPanelWord(null)
    setHighlightedIndices(new Set())
    onDeselect?.()
  }, [onDeselect])

  if (!nibDocument) {
    return <NibTextViewerSkeleton />
  }

  // Precompute flat word index offsets for each paragraph
  const paraFlatOffsets = useMemo(() => {
    if (!nibDocument) return new Map<string, number>()
    const offsets = new Map<string, number>()
    let idx = 0
    for (const page of nibDocument.pages) {
      for (const para of page.paragraphs) {
        offsets.set(`${page.pageNumber}-${para.index}`, idx)
        idx += para.allWords.length
      }
    }
    return offsets
  }, [nibDocument])

  return (
    // Literata, a face drawn for long reading on screens, in a measure that
    // keeps lines near 70 characters. The section title stays in the UI face.
    <div className="mx-auto max-w-[72ch] space-y-2 p-6 font-reading text-[17px] leading-[1.7] sm:px-8">
        {/* Section title */}
        <div className="mb-6">
          {showIndicators && <NibElementBadge type="section" />}
          <h2 className="font-display text-2xl font-semibold leading-tight tracking-tight">{sectionTitle}</h2>
        </div>

        {nibDocument.pages.map((page) => (
          <div key={page.pageNumber} data-nib-page={page.pageNumber} className="mb-6">
            {/* Page header (detected from PDF — only shown in indicators mode) */}
            {showIndicators && page.header && (
              <div className="mb-3">
                <NibElementBadge type="header" />
                <div className="text-xs text-muted-foreground/50 italic border-b border-muted pb-1">
                  {page.header.text}
                </div>
              </div>
            )}

            {/* Body paragraphs */}
            {page.paragraphs.map((para) => {
              const blockType: NibBlockType = para.blockType
              const isIntro = blockType === 'introduction'
              const isQuote = blockType === 'blockquote'
              const isEpigraph = blockType === 'epigraph'
              const isSubheading = blockType === 'subheading'
              const isFigureCaption = blockType === 'figure-caption'
              const isFootnote = (blockType as string) === 'footnote'
              const flatOffset = paraFlatOffsets.get(`${page.pageNumber}-${para.index}`) ?? 0

              // Render markdown tables as HTML tables
              if (blockType === 'table') {
                const rawMd = para.sentences[0]?.words[0]?.latexSource ?? para.sentences[0]?.words[0]?.text ?? ''
                const flatIdx = flatOffset
                const allRows = rawMd.split('\n').filter((r: string) => r.trim())
                // Separate header, separator, and body rows
                const isSeparator = (r: string) => /^\|[\s:|-]+\|$/.test(r.trim().replace(/\s/g, ''))
                const headerRow = allRows[0] ? allRows[0] : ''
                const bodyRows = allRows.filter((r: string, i: number) => i > 0 && !isSeparator(r))
                const parseRow = (row: string) => row.split('|').slice(1, -1).map((c: string) => c.trim())
                const headerCells = parseRow(headerRow)

                const renderCell = (cell: string) => {
                  // Render any $...$ LaTeX inline
                  if (cell.includes('$')) {
                    const parts = cell.split(/(\$[^$]+\$)/g)
                    return parts.map((part: string, pi: number) => {
                      if (part.startsWith('$') && part.endsWith('$')) {
                        const latex = part.slice(1, -1)
                        try {
                          return <span key={pi} dangerouslySetInnerHTML={{ __html: katex.renderToString(latex, { throwOnError: false }) }} />
                        } catch { return <span key={pi}>{part}</span> }
                      }
                      return <span key={pi}>{part}</span>
                    })
                  }
                  return cell
                }

                const isTableCursor = vimMode === 'normal' && vimCursorIndex === flatIdx
                const isTableHighlighted = highlightedIndices.has(flatIdx) || vimSelectedIndices?.has(flatIdx)
                return (
                  <div
                    key={`${page.pageNumber}-p${para.index}`}
                    ref={el => { if (el) wordSpanRefs.current.set(flatIdx, el as any) }}
                    data-word-index={flatIdx}
                    className={`my-4 overflow-x-auto rounded-md cursor-pointer transition-all ${
                      isTableCursor ? 'ring-2 ring-yellow-400 bg-yellow-400/10' :
                      isTableHighlighted ? 'ring-2 ring-blue-400 bg-blue-500/10' :
                      'hover:ring-1 hover:ring-primary/30'
                    }`}
                    onClick={(e) => {
                      const word = para.sentences[0]?.words[0]
                      if (word) handleWordClick(word, e.currentTarget)
                    }}
                  >
                    <table className="border-collapse border border-border text-sm">
                      <thead>
                        <tr className="bg-muted/50">
                          {headerCells.map((cell: string, ci: number) => (
                            <th key={ci} className="border border-border px-3 py-1.5 text-left font-semibold">
                              {renderCell(cell)}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {bodyRows.map((row: string, ri: number) => {
                          const cells = parseRow(row)
                          return (
                            <tr key={ri} className={ri % 2 === 0 ? '' : 'bg-muted/20'}>
                              {cells.map((cell: string, ci: number) => (
                                <td key={ci} className="border border-border px-3 py-1.5">
                                  {renderCell(cell)}
                                </td>
                              ))}
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )
              }

              // Render code blocks with inline LaTeX rendering
              if (blockType === 'code-block') {
                const code = para.sentences[0]?.words[0]?.latexSource ?? para.sentences[0]?.words[0]?.text ?? ''
                const codeFlatIdx = flatOffset
                const isCodeCursor = vimMode === 'normal' && vimCursorIndex === codeFlatIdx
                const isCodeHighlighted = highlightedIndices.has(codeFlatIdx) || vimSelectedIndices?.has(codeFlatIdx)
                const codeLines = code.split('\n')
                return (
                  <div
                    key={`${page.pageNumber}-p${para.index}`}
                    ref={el => { if (el) wordSpanRefs.current.set(codeFlatIdx, el as any) }}
                    data-word-index={codeFlatIdx}
                    className={`my-4 cursor-pointer transition-all rounded-md ${
                      isCodeCursor ? 'ring-2 ring-yellow-400' :
                      isCodeHighlighted ? 'ring-2 ring-blue-400' :
                      'hover:ring-1 hover:ring-primary/30'
                    }`}
                    onClick={(e) => {
                      const word = para.sentences[0]?.words[0]
                      if (word) handleWordClick(word, e.currentTarget)
                    }}
                  >
                    <pre className="bg-muted/50 border border-border rounded-md p-4 text-sm font-mono overflow-x-auto whitespace-pre leading-relaxed">
                      {codeLines.map((line: string, li: number) => (
                        <span key={li}>
                          {line.includes('$') ? (
                            line.split(/(\$[^$]+\$)/g).map((part: string, pi: number) => {
                              if (part.startsWith('$') && part.endsWith('$')) {
                                const latex = part.slice(1, -1)
                                try {
                                  return <span key={pi} dangerouslySetInnerHTML={{ __html: katex.renderToString(latex, { throwOnError: false }) }} />
                                } catch { return <span key={pi}>{part}</span> }
                              }
                              return <span key={pi}>{part}</span>
                            })
                          ) : line}
                          {li < codeLines.length - 1 ? '\n' : ''}
                        </span>
                      ))}
                    </pre>
                  </div>
                )
              }

              // Render sub-headings through ParagraphRenderer so words are selectable
              if (isSubheading) {
                const text = para.sentences.map((s: any) => s.text).join(' ')
                // Skip if this subheading duplicates the section title
                const normalizedText = text.replace(/^\d+(\.\d+)*\s+/, '').trim().toLowerCase()
                const normalizedTitle = sectionTitle.replace(/^\d+(\.\d+)*\s+/, '').trim().toLowerCase()
                if (normalizedText === normalizedTitle) return null

                return (
                  <div key={`${page.pageNumber}-p${para.index}`} className="mt-6 mb-3">
                    {showIndicators && (
                      <div className="mb-1">
                        <NibElementBadge type={blockType} />
                      </div>
                    )}
                    <div className="text-lg font-bold" role="heading" aria-level={3}>
                      <ParagraphRenderer
                        para={para}
                        pageNumber={page.pageNumber}
                        selectedWord={selectedWord}
                        onWordClick={handleWordClick}
                        flatIndexStart={flatOffset}
                        registerWordSpan={registerWordSpan}
                        vimSelectedIndices={vimSelectedIndices}
                        highlightedIndices={highlightedIndices}
                        showIndicators={false}
                        vimCursorIndex={vimCursorIndex}
                        vimMode={vimMode}
                        textSizeClass={textSizeClass}
                        lineHeightClass={lineHeightClass}
                      />
                    </div>
                  </div>
                )
              }

              return (
                <div
                  key={`${page.pageNumber}-p${para.index}`}
                  className={`mb-4 ${
                    isIntro ? 'border-l-2 border-teal-500/40 pl-4' : ''
                  }${
                    isQuote ? 'border-l-2 border-indigo-500/40 pl-4 italic' : ''
                  }${
                    isEpigraph ? 'border-l-2 border-violet-500/40 pl-4 italic text-muted-foreground' : ''
                  }${
                    isFigureCaption ? 'text-sm text-muted-foreground italic text-center' : ''
                  }${
                    isFootnote ? 'text-xs text-muted-foreground border-t border-border/30 pt-2 mt-4' : ''
                  }`}
                >
                  {showIndicators && (
                    <div className="mb-1">
                      <NibElementBadge type={blockType} />
                      <span className="text-[9px] text-muted-foreground/40 ml-1 font-mono">
                        {para.sentences.length}s · {para.allWords.length}w
                      </span>
                    </div>
                  )}
                  <ParagraphRenderer
                    para={para}
                    pageNumber={page.pageNumber}
                    selectedWord={selectedWord}
                    onWordClick={handleWordClick}
                    flatIndexStart={flatOffset}
                    registerWordSpan={registerWordSpan}
                    vimSelectedIndices={vimSelectedIndices}
                    highlightedIndices={highlightedIndices}
                    showIndicators={showIndicators}
                    vimCursorIndex={vimCursorIndex}
                    vimMode={vimMode}
                    textSizeClass={textSizeClass}
                    lineHeightClass={lineHeightClass}
                  />
                </div>
              )
            })}

            {/* List items */}
            {page.listItems.length > 0 && (
              <div className="my-3 space-y-1">
                {showIndicators && <NibElementBadge type="list-item" />}
                {page.listItems.map((item, i) => (
                  <div key={i} className="flex gap-2 text-sm" style={{ paddingLeft: `${item.depth * 16}px` }}>
                    <span className="text-muted-foreground font-mono shrink-0">{item.marker}</span>
                    <span>{item.text}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Figures with images */}
            {page.figures.length > 0 && (
              <div className="my-4 space-y-4">
                {showIndicators && <NibElementBadge type="figure" />}
                {page.figures.map((fig, i) => (
                  <div key={i} className="flex flex-col items-center gap-2">
                    {fig.imageSrc && (
                      <img
                        src={fig.imageSrc}
                        alt={fig.label ? `${fig.label}: ${fig.caption}` : 'Figure'}
                        className="max-w-full h-auto rounded border border-muted"
                      />
                    )}
                    {(fig.label || fig.caption) && (
                      <p className="text-sm text-muted-foreground text-center">
                        {fig.label && <span className="font-semibold">{fig.label}.</span>}
                        {fig.caption && ` ${fig.caption}`}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Footnotes */}
            {page.footnotes.length > 0 && (
              <div className="mt-4 pt-2 border-t border-muted">
                {showIndicators && <NibElementBadge type="footnote" />}
                {page.footnotes.map((fn, i) => (
                  <p key={i} className="text-xs text-muted-foreground mb-1">
                    <sup className="font-medium">{fn.marker}</sup> {fn.text}
                  </p>
                ))}
              </div>
            )}

            {/* Footer (usually page number — only shown in indicators mode) */}
            {showIndicators && page.footer && (
              <div className="mt-2">
                <NibElementBadge type="footer" />
                <div className="text-xs text-muted-foreground/40 text-center">
                  {page.footer.text}
                </div>
              </div>
            )}
          </div>
        ))}

        {/* Floating word info panel — only when anchor is set (click or Enter) */}
        {panelWord && wordAnchorEl && (
          <WordInfoPanel
            word={panelWord}
            anchorEl={wordAnchorEl}
            showIndicators={showIndicators}
            onClose={handleClosePanel}
            bookId={bookId}
            bookTitle={bookTitle}
            sectionTitle={sectionTitle}
            panelMode={vimMode === 'sentence' ? 'sentence' : 'word'}
          />
        )}
    </div>
  )
})
