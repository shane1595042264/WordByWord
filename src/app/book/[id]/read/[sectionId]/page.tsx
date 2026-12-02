'use client'

import { use, useCallback, useMemo, useRef, useState, useEffect, useLayoutEffect, type MutableRefObject } from 'react'
import { notFound, useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { reportLazyImportError, notifyChunkReloadOnce } from '@/lib/lazy-import-error'
import { useReader } from '@/hooks/use-reader'
import { useAutoTrack } from '@/hooks/use-auto-track'
import { useShortcut } from '@/hooks/use-shortcuts'
import { PDFViewer } from '@/components/reader/pdf-viewer'
import { TextViewer } from '@/components/reader/text-viewer'
import { NibTextViewer, NibTextViewerSkeleton, type NibTextViewerHandle, type CursorLineInfo } from '@/components/reader/nib-text-viewer'
import { SideBySideViewer } from '@/components/reader/side-by-side-viewer'
import { TocViewer } from '@/components/reader/toc-viewer'
import { SectionSidebar } from '@/components/reader/section-sidebar'
import { ReaderToolbar } from '@/components/reader/reader-toolbar'
import { VimStatusBar } from '@/components/reader/vim-status-bar'
import { BookCompleteCelebration } from '@/components/reader/book-complete-celebration'
import { RelativeLineNumbers } from '@/components/reader/relative-line-numbers'
import { Button } from '@/components/ui/button'
import { useVimMode, getEffectiveRulebook } from '@/lib/vim'
import { EDGE_DELTA } from '@/lib/vim/use-vim-mode'
import { NibService } from '@/lib/services/nib-service'
import { BookRepository } from '@/lib/repositories'
import { db } from '@/lib/db/database'
import { resolvePdfPageNav, clampPage } from '@/lib/reader/page-navigation'
import { resolveTextViewPosition, type SavedTextPosition } from '@/lib/reader/text-view-position'
import type { PdfTextCursorHandle } from '@/lib/pdf-text/types'
import type { NibDocument } from '@/lib/nib'
import type { VimRule } from '@/lib/vim'

/**
 * The slice of a viewer handle the vim callbacks drive. NibTextViewer (text and
 * side-by-side views) and the PDF text cursor (PDF view) both implement it, so
 * the page can hand each keystroke to whichever pane is on screen.
 */
type VimTarget = Pick<NibTextViewerHandle,
  | 'selectWordByDelta' | 'selectSentenceByDelta' | 'selectCurrentLine' | 'selectToEnd' | 'selectToStart'
  | 'getSelectedText' | 'clearVimSelection' | 'confirmSelection' | 'selectWordVertical' | 'selectSentenceVertical'
>

export default function ReaderPage({ params }: { params: Promise<{ id: string; sectionId: string }> }) {
  const { id: bookId, sectionId } = use(params)
  const router = useRouter()
  /**
   * Restore params read lazily from the URL: `sp`/`wi` from Continue Reading,
   * `page` from PDF view's Next/Prev when it crosses into another section.
   * Keyed by sectionId because this component stays mounted across section
   * navigation — the params of the section we arrived from must not apply to
   * the one we moved to.
   */
  const restoreRef = useRef<{ forSectionId: string; scrollProgress: number | null; wordIndex: number | null; page: number | null; applied: boolean; pageApplied: boolean } | null>(null)
  /**
   * Parsed on first use from inside the restore effects, NOT during the initial
   * render. Arriving here via a client-side router.push — which is what the
   * login page does after signing in from a deep link — renders this component
   * before the pushed URL is committed to window.location, so an
   * initial-render parse saw an empty search string and latched both params to
   * null forever. Effects run after the commit, so by then the query string is
   * there. Still parsed exactly once per section: a mid-read re-render must not
   * yank the reader back to the arrival position.
   */
  const getRestore = useCallback(() => {
    if (restoreRef.current === null || restoreRef.current.forSectionId !== sectionId) {
      const qs = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null
      const pageParam = qs?.get('page') ? Number(qs.get('page')) : null
      restoreRef.current = {
        forSectionId: sectionId,
        scrollProgress: qs?.get('sp') ? Number(qs.get('sp')) : null,
        wordIndex: qs?.get('wi') ? Number(qs.get('wi')) : null,
        page: pageParam != null && Number.isFinite(pageParam) ? pageParam : null,
        applied: false,
        pageApplied: false,
      }
    }
    return restoreRef.current
  }, [sectionId])
  const {
    book, section, chapterSections, allBookSections,
    viewMode, setViewMode,
    readingMode, setReadingMode,
    prevSection, nextSection,
    loading, error, refresh, refreshReadStatus,
  } = useReader(bookId, sectionId)

  const contentRef = useRef<HTMLDivElement>(null)
  const textScrollRef = useRef<HTMLDivElement | null>(null) as MutableRefObject<HTMLDivElement | null>
  const pdfScrollRef = useRef<HTMLDivElement | null>(null) as MutableRefObject<HTMLDivElement | null>
  const [sectionProgress, setSectionProgress] = useState(0)
  const [showIndicators, setShowIndicators] = useState(false)
  const [syncScroll, setSyncScroll] = useState(true)
  const [showLineNumbers, setShowLineNumbers] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const nibTextViewerRef = useRef<NibTextViewerHandle>(null)
  /** The PDF view's word cursor (set by PDFViewer while PDF view is on screen). */
  const pdfCursorRef = useRef<PdfTextCursorHandle | null>(null)
  const yankFlashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [effectiveRulebook, setEffectiveRulebook] = useState<VimRule[]>([])
  const [cursorLine, setCursorLine] = useState(0)
  const [totalVisualLines, setTotalVisualLines] = useState(0)
  const [lastTextLine, setLastTextLine] = useState(0)
  const [linePositions, setLinePositions] = useState<number[]>([])
  const [yankFlash, setYankFlash] = useState('')
  const [sideBySideTextProgress, setSideBySideTextProgress] = useState(0)
  /** Flat word index of the currently selected word (for position restore) */
  const [selectedWordIndex, setSelectedWordIndex] = useState<number | null>(null)
  const [showCelebration, setShowCelebration] = useState(false)

  // Hoisted callback for cursor line changes (avoids useCallback in JSX)
  const handleCursorLineChange = useCallback((info: CursorLineInfo) => {
    setCursorLine(info.cursorLine)
    setTotalVisualLines(info.totalLines)
    setLastTextLine(info.lastTextLine)
    setLinePositions(info.linePositions)
    // Track word index for position restore
    const idx = nibTextViewerRef.current?.getVimCursorIndex()
    if (idx !== undefined) setSelectedWordIndex(idx)
  }, [])

  const [globalKeyOverrides, setGlobalKeyOverrides] = useState<Record<string, string>>({})

  // Load user keymap overrides on mount
  useEffect(() => {
    import('@/lib/services/settings-service').then(({ SettingsService }) => {
      const svc = new SettingsService()
      const overrides = svc.getSettings().keymapOverrides ?? {}
      setEffectiveRulebook(getEffectiveRulebook(overrides))
      setGlobalKeyOverrides(overrides)
    }, (err) => reportLazyImportError('reader keymap load', err))
  }, [])

  // ── Vim engine (every view: text and side-by-side drive NibTextViewer, PDF view drives the text-layer cursor) ──
  // EPUBs have no PDF, so their pane is always the text viewer whatever viewMode says.
  const hasPdf = !!book?.pdfBlob
  const isPdfPane = viewMode === 'pdf' && hasPdf
  const isPdfPaneRef = useRef(isPdfPane)
  isPdfPaneRef.current = isPdfPane
  /** The handle the vim callbacks should talk to right now. */
  const vimTarget = useCallback((): VimTarget | null => (
    isPdfPaneRef.current ? pdfCursorRef.current : nibTextViewerRef.current
  ), [])
  /** The pane the vim scroll motions (d/u/Ctrl+E/Ctrl+Y/gg/G) should move. */
  const vimScrollRef = useMemo<React.RefObject<HTMLElement | null>>(() => ({
    get current() { return isPdfPane ? pdfScrollRef.current : textScrollRef.current },
  }), [isPdfPane])

  const vim = useVimMode({
    enabled: true,
    scrollRef: vimScrollRef,
    onSelectWord: useCallback((delta: number) => {
      // gg / G in PDF view: the engine has already started a smooth scroll to
      // the pane's edge, and PDF pages render lazily, so moving the cursor now
      // would clamp it to the last RENDERED word and abort that scroll. Let
      // the cursor land once the pane has settled and the edge page exists.
      if (isPdfPaneRef.current && Math.abs(delta) >= EDGE_DELTA) {
        pdfCursorRef.current?.requestEdgeSelection(delta > 0 ? 1 : -1)
        return
      }
      vimTarget()?.selectWordByDelta(delta)
    }, [vimTarget]),
    onSelectSentence: useCallback((delta: number) => {
      vimTarget()?.selectSentenceByDelta(delta)
    }, [vimTarget]),
    // W / S need the NIB model (isLatex flags, paragraphs). The PDF text layer
    // has neither, so in PDF view W is plain w and S keeps its old 3-sentence hop.
    onSelectBigWord: useCallback((direction: number) => {
      if (isPdfPaneRef.current) pdfCursorRef.current?.selectWordByDelta(direction)
      else nibTextViewerRef.current?.selectBigWordByDelta(direction)
    }, []),
    onSelectParagraph: useCallback((direction: number) => {
      if (isPdfPaneRef.current) {
        for (let i = 0; i < 3; i++) pdfCursorRef.current?.selectSentenceByDelta(direction)
      } else {
        nibTextViewerRef.current?.selectParagraphByDelta(direction)
      }
    }, []),
    onSelectLine: useCallback(() => {
      vimTarget()?.selectCurrentLine()
    }, [vimTarget]),
    onSelectToEnd: useCallback(() => {
      vimTarget()?.selectToEnd()
    }, [vimTarget]),
    onSelectToStart: useCallback(() => {
      vimTarget()?.selectToStart()
    }, [vimTarget]),
    onYank: useCallback(() => {
      const text = vimTarget()?.getSelectedText()
      if (text) {
        if (yankFlashTimerRef.current) clearTimeout(yankFlashTimerRef.current)
        navigator.clipboard.writeText(text).then(() => {
          const preview = text.length > 40 ? text.slice(0, 40) + '…' : text
          setYankFlash(`Copied: "${preview}"`)
          yankFlashTimerRef.current = setTimeout(() => setYankFlash(''), 1500)
        }).catch(() => {
          // Fallback for browsers that block clipboard API
          const ta = document.createElement('textarea')
          ta.value = text
          ta.style.position = 'fixed'
          ta.style.opacity = '0'
          document.body.appendChild(ta)
          ta.select()
          document.execCommand('copy')
          document.body.removeChild(ta)
          setYankFlash('Copied!')
          yankFlashTimerRef.current = setTimeout(() => setYankFlash(''), 1500)
        })
      } else {
        // Nothing to yank — say so instead of failing silently.
        if (yankFlashTimerRef.current) clearTimeout(yankFlashTimerRef.current)
        setYankFlash('Nothing selected to copy')
        yankFlashTimerRef.current = setTimeout(() => setYankFlash(''), 1500)
      }
    }, [vimTarget]),
    onClearSelection: useCallback(() => {
      vimTarget()?.clearVimSelection()
    }, [vimTarget]),
    onConfirmSelection: useCallback(() => {
      vimTarget()?.confirmSelection()
    }, [vimTarget]),
    onSelectWordVertical: useCallback((direction: number) => {
      vimTarget()?.selectWordVertical(direction)
    }, [vimTarget]),
    onSelectSentenceVertical: useCallback((direction: number) => {
      vimTarget()?.selectSentenceVertical(direction)
    }, [vimTarget]),
    rulebook: effectiveRulebook.length > 0 ? effectiveRulebook : undefined,
  })

  // Clear pending yank-flash timer on unmount (avoids setState on unmounted component).
  useEffect(() => () => {
    if (yankFlashTimerRef.current) clearTimeout(yankFlashTimerRef.current)
  }, [])

  // Compute effective progress: cursor line / last text line for text modes,
  // text-side scroll for side-by-side, PDF scroll for PDF mode
  const effectiveProgress = useMemo(() => {
    if ((viewMode === 'text' || viewMode === 'side-by-side') && lastTextLine > 0) {
      return Math.min(100, Math.round((cursorLine / lastTextLine) * 100))
    }
    if (viewMode === 'side-by-side') {
      return sideBySideTextProgress
    }
    return sectionProgress
  }, [cursorLine, lastTextLine, sectionProgress, viewMode, sideBySideTextProgress])

  // ── Auto-save last-accessed position (for Continue Reading) ──
  const positionRef = useRef({ sectionId, progress: 0, wordIndex: null as number | null })
  const bookRepoRef = useRef<BookRepository | null>(null)
  if (bookRepoRef.current === null) bookRepoRef.current = new BookRepository()

  useEffect(() => { positionRef.current.sectionId = sectionId }, [sectionId])
  useEffect(() => { positionRef.current.progress = effectiveProgress }, [effectiveProgress])
  useEffect(() => { positionRef.current.wordIndex = selectedWordIndex }, [selectedWordIndex])

  // The text pane renders for text view and for every book without a PDF (EPUBs).
  const textPaneOnScreenRef = useRef(false)
  textPaneOnScreenRef.current = viewMode === 'text' || !hasPdf

  /**
   * The position to save right now. In the text pane a mouse/trackpad scroll
   * never moves the vim cursor, so once the cursor is off screen the viewport
   * decides the position instead (KAN-372, see resolveTextViewPosition).
   */
  const resolvePosition = useCallback((): SavedTextPosition => {
    const { progress, wordIndex } = positionRef.current
    const viewer = nibTextViewerRef.current
    const el = textScrollRef.current
    if (!textPaneOnScreenRef.current || !viewer || !el) return { progress, wordIndex }
    const cursor = viewer.getVimCursorIndex()
    const cursorInView = viewer.isWordInView(cursor)
    return resolveTextViewPosition({
      cursorProgress: progress,
      cursorWordIndex: cursor,
      cursorInView,
      viewportWordIndex: cursorInView ? null : viewer.getViewportWordIndex(),
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    })
  }, [])

  // Whether the debounced save below has a write waiting, and which section the
  // reader's saved position has been restored for. Unmount uses both (KAN-434).
  const lastAccessedPendingRef = useRef(false)
  const positionSettledRef = useRef<string | null>(null)
  const savedLastSectionIdRef = useRef<string | null | undefined>(undefined)
  savedLastSectionIdRef.current = book?.lastAccessedSectionId

  // Debounced save: fires 2s after any position change. `sectionProgress`
  // follows text-pane scrolling, so a scroll-only session schedules a save too.
  useEffect(() => {
    if (!bookId || !sectionId) return
    lastAccessedPendingRef.current = true
    const timer = setTimeout(() => {
      lastAccessedPendingRef.current = false
      const { progress, wordIndex } = resolvePosition()
      bookRepoRef.current?.updateLastAccessed(bookId, positionRef.current.sectionId, progress, wordIndex)
    }, 2000)
    return () => clearTimeout(timer)
  }, [bookId, sectionId, effectiveProgress, selectedWordIndex, sectionProgress, resolvePosition])

  // Leaving the reader (Dashboard, Ctrl+B, Prev/Next, sidebar, Back) is a
  // client-side navigation that unmounts this page, so the timer above is
  // cancelled. Write its pending save now instead of dropping it. A layout
  // cleanup runs before the child viewers' refs are detached, so
  // resolvePosition() still sees the live pane. Skipped when the position this
  // section had saved hasn't been restored yet: the pane is still at its entry
  // point, and saving that would overwrite where the reader left off.
  useLayoutEffect(() => () => {
    if (!lastAccessedPendingRef.current) return
    const savedSectionId = savedLastSectionIdRef.current
    const leavingSectionId = positionRef.current.sectionId
    if (savedSectionId === leavingSectionId && positionSettledRef.current !== leavingSectionId) return
    lastAccessedPendingRef.current = false
    const { progress, wordIndex } = resolvePosition()
    bookRepoRef.current?.updateLastAccessed(bookId, leavingSectionId, progress, wordIndex)
  }, [bookId, resolvePosition])

  // Save immediately on page unload / tab hide (best-effort).
  // Must be synchronous — the browser does not await async work during these
  // events, so the IDB put() has to be queued before the handler returns.
  useEffect(() => {
    if (!bookId) return
    const flush = () => {
      const { progress, wordIndex } = resolvePosition()
      bookRepoRef.current?.updateLastAccessed(bookId, positionRef.current.sectionId, progress, wordIndex)
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('beforeunload', flush)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.removeEventListener('beforeunload', flush)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [bookId, resolvePosition])

  // ── Page-level navigation ──
  const startPage = section?.startPage ?? 1
  const endPage = section?.endPage ?? 1

  const [currentPage, setCurrentPage] = useState(startPage)
  // Tracks which section currentPage has been reconciled for. The persist effect
  // below uses this to avoid writing a stale currentPage (belonging to the section
  // we just navigated away from) into a freshly-navigated section's row.
  const [reconciledSectionId, setReconciledSectionId] = useState<string | null>(null)

  // Reset page/progress when section changes, resume from lastPageViewed if available
  useEffect(() => {
    if (section) {
      // A `?page=N` arrival — PDF view's Next/Prev crossing a section boundary —
      // names the exact page to open on; it beats the section's saved page.
      const restore = getRestore()
      let validPage: number
      if (restore.page != null && !restore.pageApplied) {
        validPage = clampPage(restore.page, section)
        restore.pageApplied = true
        // One-shot: drop the param from the address bar so a reload or
        // Back/Forward resumes from the saved position instead of re-opening
        // the arrival page. (restore.page stays set in the ref so this
        // section's scroll-percent restore still knows to stand down.)
        if (typeof window !== 'undefined') {
          const url = new URL(window.location.href)
          if (url.searchParams.has('page')) {
            url.searchParams.delete('page')
            window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
          }
        }
      } else {
        // Clamp lastPageViewed to valid bounds to prevent stale/corrupt values
        // from leaving currentPage beyond navEndPage (which disables the Next button)
        const saved = section.lastPageViewed
        validPage = saved != null
          ? Math.max(section.startPage, Math.min(saved, section.endPage))
          : section.startPage
      }
      setCurrentPage(validPage)
      setSectionProgress(section.scrollProgress ?? 0)
      // Mark currentPage as now belonging to this section, gating the persist effect.
      setReconciledSectionId(section.id)
    }
  }, [section?.id])  // eslint-disable-line react-hooks/exhaustive-deps

  // Restore PDF scroll position when returning to a section directly
  // (not via Continue Reading which uses URL params handled in text mode)
  useEffect(() => {
    if (viewMode !== 'pdf' || !section) return

    const restore = getRestore()
    // Skip if Continue Reading scroll param exists (handled via currentPage already)
    if (restore && !restore.applied && restore.scrollProgress != null) { positionSettledRef.current = sectionId; return }
    // A `?page=N` arrival already opened the viewer on page N — restoring the
    // section's old scroll percent would drag the reader off the page they asked for.
    if (restore && restore.page != null) { positionSettledRef.current = sectionId; return }

    const savedProgress = section.scrollProgress
    if (savedProgress == null || savedProgress <= 0) { positionSettledRef.current = sectionId; return }

    // Wait for PDF pages to render before scrolling
    const timer = setTimeout(() => {
      const el = pdfScrollRef.current
      if (el && el.scrollHeight > el.clientHeight) {
        const maxScroll = el.scrollHeight - el.clientHeight
        el.scrollTop = (savedProgress / 100) * maxScroll
      }
      positionSettledRef.current = sectionId
    }, 800)

    return () => clearTimeout(timer)
  }, [section?.id, viewMode]) // eslint-disable-line react-hooks/exhaustive-deps

  // Parse section text through .nib pipeline
  // Prefer rich PDF parsing (with font/bold info) when PDF blob is available.
  // Falls back to flat text parsing for scanned/AI-extracted text.
  const [nibDocument, setNibDocument] = useState<NibDocument | null>(null)
  const [parseError, setParseError] = useState(false)

  // Effective end page: always include at least the next section's start page
  // so the PDF shows all content that the nib parser merged (cross-page paragraphs).
  // This means sections can overlap on the PDF side — that's fine, we'll show
  // a divider line so the reader knows where the section boundary is.
  const effectiveEndPage = useMemo(() => {
    let ep = endPage
    // Include pages from nibDocument if it parsed more
    if (nibDocument) {
      ep = Math.max(ep, startPage + nibDocument.pages.length - 1)
    }
    // Always extend to include the next section's start page (overlap)
    if (nextSection?.startPage && nextSection.startPage > endPage) {
      ep = Math.max(ep, nextSection.startPage)
    }
    return ep
  }, [endPage, startPage, nibDocument, nextSection?.startPage])
  const totalSectionPages = effectiveEndPage - startPage + 1
  // In PDF-only mode, don't count overlap pages — each section shows unique pages only
  const pdfOnlyTotalPages = endPage - startPage + 1

  // In text mode, all section text is shown at once — no page-level navigation.
  // Prev/Next should jump directly to prev/next section.
  const isTextMode = viewMode === 'text'
  // In side-by-side mode the PDF renders up to effectiveEndPage, so navigation
  // must match — otherwise the toolbar shows more pages than the user can reach.
  const navEndPage = viewMode === 'side-by-side' ? effectiveEndPage : endPage
  // PDF view: Next/Prev mean "the next/previous PDF page", crossing section
  // boundaries when needed. Sections overlap on pages (a sub-section often
  // starts mid-page), so "next section at its start page" used to re-show the
  // page already on screen. The resolver targets the page itself and picks the
  // section that owns it; a cross-section hop carries the page in `?page=`.
  const pdfPrevTarget = useMemo(
    () => (isPdfPane ? resolvePdfPageNav(allBookSections, sectionId, currentPage, -1) : null),
    [isPdfPane, allBookSections, sectionId, currentPage],
  )
  const pdfNextTarget = useMemo(
    () => (isPdfPane ? resolvePdfPageNav(allBookSections, sectionId, currentPage, 1) : null),
    [isPdfPane, allBookSections, sectionId, currentPage],
  )
  const canGoPrev = isTextMode ? !!prevSection : isPdfPane ? pdfPrevTarget !== null : (currentPage > startPage || !!prevSection)
  const canGoNext = isTextMode ? !!nextSection : isPdfPane ? pdfNextTarget !== null : (currentPage < navEndPage || !!nextSection)

  /** A cross-section hop held back until the completion celebration closes. */
  const pendingPdfNavRef = useRef<string | null>(null)

  const applyPdfNav = useCallback(async (target: typeof pdfNextTarget) => {
    if (!target) return
    if (target.kind === 'page') {
      setCurrentPage(target.page)
      return
    }
    const href = `/book/${bookId}/read/${target.sectionId}?page=${target.page}`
    // Sections a forward hop skipped are never opened, so auto-track can't mark
    // them; they hold only pages the reader just paged through.
    let bookJustCompleted = false
    if (target.skippedSectionIds) {
      try {
        const { SectionRepository } = await import('@/lib/repositories')
        const { db } = await import('@/lib/db/database')
        const sectionRepo = new SectionRepository()
        for (const id of target.skippedSectionIds) {
          const s = await db.sections.get(id)
          if (!s || s.isRead) continue
          if (await sectionRepo.markAsRead(id)) bookJustCompleted = true
        }
      } catch (err) {
        console.error('Failed to mark skipped sections as read:', err)
        toast.error('Could not mark section as read', {
          description: 'Open the skipped section and use Mark as Read in the toolbar.',
          duration: 5000,
        })
      }
    }
    // This page remounts on a section change, so the celebration has to show
    // here, before the push.
    if (bookJustCompleted) {
      pendingPdfNavRef.current = href
      setShowCelebration(true)
      return
    }
    router.push(href)
  }, [bookId, router])

  const goToPrevPage = useCallback(() => {
    if (isTextMode) {
      if (prevSection) router.push(`/book/${bookId}/read/${prevSection.id}`)
      return
    }
    if (isPdfPane) {
      applyPdfNav(pdfPrevTarget)
      return
    }
    if (currentPage > startPage) {
      setCurrentPage(p => p - 1)
    } else if (prevSection) {
      router.push(`/book/${bookId}/read/${prevSection.id}`)
    }
  }, [isTextMode, isPdfPane, applyPdfNav, pdfPrevTarget, currentPage, startPage, prevSection, bookId, router])

  const goToNextPage = useCallback(() => {
    if (isTextMode) {
      if (nextSection) router.push(`/book/${bookId}/read/${nextSection.id}`)
      return
    }
    if (isPdfPane) {
      applyPdfNav(pdfNextTarget)
      return
    }
    if (currentPage < navEndPage) {
      setCurrentPage(p => p + 1)
    } else if (nextSection) {
      router.push(`/book/${bookId}/read/${nextSection.id}`)
    }
  }, [isTextMode, isPdfPane, applyPdfNav, pdfNextTarget, currentPage, navEndPage, nextSection, bookId, router])

  const handlePageChange = useCallback((page: number) => {
    setCurrentPage(page)
  }, [])

  // Use richContent (Mathpix Markdown) as fallback when extractedText is null
  const sectionText = section?.extractedText || section?.richContent || null

  useEffect(() => {
    if (!book || !section) { setNibDocument(null); setParseError(false); return }
    // A section with no stored text (TOC Only uploads, divided/merged ranges)
    // still has its words in book.pdfBlob, so only bail when there is nothing
    // to parse at all.
    if (!sectionText && !section.richContent && !book.pdfBlob) { setNibDocument(null); setParseError(false); return }
    setParseError(false)

    let cancelled = false
    const isIntroSection = /introduction$/i.test(section.title.replace(/\s*—\s*/, ' ').trim())

    // Priority 1: richContent (Mathpix Markdown) — synchronous, no flash
    if (section.richContent) {
      ;(async () => {
        const { NibMarkdownParser } = await import('@/lib/nib/markdown-parser')
        const mdParser = new NibMarkdownParser()
        const docData = mdParser.parse(section.richContent!, book.title, book.author)
        const { NibDocument: NibDoc } = await import('@/lib/nib')
        const doc = NibDoc.fromData(docData)
        if (!cancelled) setNibDocument(doc)
      })().catch((err: unknown) => {
        // Without this the branch had no rejection path at all: nibDocument
        // stayed null with parseError false, so the text pane sat on
        // <NibTextViewerSkeleton /> forever and textContentReady never armed
        // auto-track. Setting parseError drops the chain through to TextViewer,
        // which still has sectionText (extractedText, or the raw markdown).
        reportLazyImportError('reader richContent markdown parse', err)
        if (cancelled) return
        setNibDocument(null)
        setParseError(true)
        toast.error('Text extraction failed. Try switching to PDF view.', { duration: 5000 })
      })
      return () => { cancelled = true }
    }

    // Priority 2: rich PDF parsing (preserves bold/italic font info)
    if (book.pdfBlob) {
      const nibService = new NibService()
      nibService.parsePages(
        book.pdfBlob,
        section.startPage,
        section.endPage,
        book.title,
        book.author,
        isIntroSection ? undefined : section.title,
        nextSection?.title,
        nextSection?.startPage,
      ).then(doc => {
        if (cancelled) return
        if (!sectionText && doc.wordCount === 0) {
          // No stored text and no text layer on these pages: a real scan.
          setNibDocument(null)
          setParseError(true)
          return
        }
        setNibDocument(doc)
      }).catch(() => {
        if (cancelled) return
        if (!sectionText) {
          setNibDocument(null)
          setParseError(true)
          toast.error('Text extraction failed. Try switching to PDF view.', { duration: 5000 })
          return
        }
        // Fallback to text-based parsing
        try {
          const fallbackService = new NibService()
          if (isIntroSection) {
            setNibDocument(fallbackService.parseExtractedTextIntroOnly(
              sectionText,
              book.title,
              book.author,
              section.startPage,
            ))
          } else {
            setNibDocument(fallbackService.parseExtractedTextBodyOnly(
              sectionText,
              book.title,
              book.author,
              section.startPage,
              section.title,
            ))
          }
        } catch (err) {
          console.error('Nib text fallback parsing failed:', err)
          setNibDocument(null)
          setParseError(true)
          toast.error('Text extraction failed. Try switching to PDF view.', { duration: 5000 })
        }
      })
    } else if (sectionText) {
      // Priority 3: Text-based parsing (when no PDF blob)
      try {
        const nibService = new NibService()
        if (book.format === 'epub') {
          // One EPUB section is one whole chapter: no PDF intro overflow to strip.
          setNibDocument(nibService.parseExtractedTextWholeChapter(
            sectionText,
            book.title,
            book.author,
            section.startPage,
          ))
        } else if (isIntroSection) {
          setNibDocument(nibService.parseExtractedTextIntroOnly(
            sectionText,
            book.title,
            book.author,
            section.startPage,
          ))
        } else {
          setNibDocument(nibService.parseExtractedTextBodyOnly(
            sectionText,
            book.title,
            book.author,
            section.startPage,
            section.title,
          ))
        }
      } catch (err) {
        console.error('Nib text parsing failed:', err)
        setNibDocument(null)
        setParseError(true)
        toast.error('Text extraction failed. Try switching to PDF view.', { duration: 5000 })
      }
    } else {
      setNibDocument(null)
    }

    return () => { cancelled = true }
  }, [sectionText, section?.richContent, section?.title, book, section?.startPage, section?.endPage, nextSection?.title, nextSection?.startPage]) // eslint-disable-line react-hooks/exhaustive-deps

  const handleMarkedRead = useCallback((bookJustCompleted?: boolean) => {
    refreshReadStatus()
    if (bookJustCompleted) setShowCelebration(true)
  }, [refreshReadStatus])

  const handleCelebrationDismiss = useCallback(() => {
    setShowCelebration(false)
    const href = pendingPdfNavRef.current
    pendingPdfNavRef.current = null
    if (href) router.push(href)
  }, [router])

  // Whether the text pane is showing real section content rather than a
  // skeleton, the parse-error panel or the "no extractable text layer" empty
  // state. Mirrors the branch order of the text pane's JSX below — all of
  // those states are shorter than the viewport, so without this auto-track
  // would mark the section read 1.5s after mount with nothing on screen.
  const textContentReady = useMemo(() => {
    if (!section) return false
    if (/^(table of )?contents$/i.test(section.title) && sectionText) return true  // TocViewer
    if (nibDocument) return true                                                   // NibTextViewer
    if (parseError && !sectionText) return false                                   // extraction-failed panel
    if (!parseError && (sectionText || section.richContent || book?.pdfBlob)) return false  // NibTextViewerSkeleton
    return !!sectionText                                                           // TextViewer (empty state when null)
  }, [section, sectionText, nibDocument, parseError, book?.pdfBlob])

  // Select first visible word when entering text/side-by-side mode (normal mode = word cursor)
  // On first load, restore to saved word index if available from Continue Reading params,
  // or fall back to section-level saved scroll progress (for direct section navigation).
  //
  // Keyed on `textContentReady` as well as the section: for a PDF-backed section
  // the viewer's content comes from an async NibService.parsePages that takes far
  // longer than the 300ms delay below, so on the first pass the container is still
  // a skeleton with maxScroll 0 and every scrollTop assignment here silently
  // no-ops. That boolean flips false -> true once per section when the real viewer
  // renders, which re-runs this against a laid-out container. Deliberately NOT
  // keyed on `nibDocument` — it is an object that can be rebuilt, which would
  // yank a mid-read reader back to the saved position.
  useEffect(() => {
    if (viewMode === 'text' || viewMode === 'side-by-side') {
      const t = setTimeout(() => {
        const restore = getRestore()
        if (restore && !restore.applied && restore.wordIndex != null) {
          // Restore to exact word position (Continue Reading)
          nibTextViewerRef.current?.selectWordByIndex(restore.wordIndex)
          restore.applied = true
        } else if (restore && !restore.applied && restore.scrollProgress != null) {
          // Restore scroll position from Continue Reading params
          const el = textScrollRef.current
          if (el) {
            const maxScroll = el.scrollHeight - el.clientHeight
            el.scrollTop = (restore.scrollProgress / 100) * maxScroll
          }
          nibTextViewerRef.current?.selectWordByDelta(0)
          restore.applied = true
        } else if (section?.scrollProgress != null && section.scrollProgress > 0) {
          // Restore from section-level saved position (returning to section directly)
          const el = textScrollRef.current
          if (el) {
            const maxScroll = el.scrollHeight - el.clientHeight
            if (maxScroll > 0) {
              el.scrollTop = (section.scrollProgress / 100) * maxScroll
            }
          }
          nibTextViewerRef.current?.selectWordByDelta(0)
        } else {
          nibTextViewerRef.current?.selectWordByDelta(0)
        }
        if (textContentReady) positionSettledRef.current = sectionId
      }, 300) // Slightly longer delay for content to render
      return () => clearTimeout(t)
    }
  }, [viewMode, section?.id, textContentReady]) // eslint-disable-line react-hooks/exhaustive-deps

  // Which pane is actually on screen. Books with no PDF (EPUBs) always render
  // the text pane whatever viewMode says, so track that one.
  const autoTrackViewMode = hasPdf ? viewMode : 'text'
  // The text pane is what renders for text view and PDF-less books; the
  // side-by-side text pane shows the nib viewer or the plain text viewer, and
  // a skeleton only while neither is available; PDF view checks its own
  // rendered pages inside the hook.
  const autoTrackContentReady = autoTrackViewMode === 'text'
    ? textContentReady
    : autoTrackViewMode === 'side-by-side'
      ? (!!nibDocument || !!sectionText)
      : true

  // Position-based read tracking (there is no timer): the section is read when
  // the reader reaches the end of its content in whichever pane they are using.
  // Only tracks after loading completes so the scroll containers are mounted.
  const { suppressAutoMark } = useAutoTrack({
    sectionId,
    isRead: loading ? true : (section?.isRead ?? false),
    onMarkedRead: handleMarkedRead,
    viewMode: autoTrackViewMode,
    readingMode,
    textScrollRef,
    pdfScrollRef,
    contentReady: autoTrackContentReady,
    pdfOnLastPage: currentPage >= endPage,
  })

  // ── Scroll progress persistence (debounced; shared by PDF and text modes) ──
  // Two timers, not one: in side-by-side both writers are live at once (the text
  // pane owns scrollProgress, the PDF pane owns lastPageViewed) and a shared
  // timer would let whichever fires last cancel the other's pending write.
  const scrollDbTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pageDbTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The write each timer is holding, so unmount can run it at once.
  const pendingScrollSaveRef = useRef<(() => void) | null>(null)
  const pendingPageSaveRef = useRef<(() => void) | null>(null)
  const saveErrorShownRef = useRef(false)

  // Rejection handler for the lazy `import('@/lib/db/database')` itself failing
  // (e.g. a stale chunk after a deploy). Mirrors the inner update().catch() so a
  // failed import doesn't silently drop the reading-position save.
  const reportPositionSaveImportError = useCallback((err: unknown) => {
    console.error('Failed to load db module to save reading position:', err)
    if (!saveErrorShownRef.current) {
      saveErrorShownRef.current = true
      toast.warning('Could not save reading position. Your progress may not be preserved.')
    }
    notifyChunkReloadOnce(err)
  }, [])

  /**
   * The single writer for `scrollProgress`, debounced 500ms. Owned by whichever
   * text pane is on screen — the plain-text container in text mode, the
   * side-by-side viewer's left pane in side-by-side. That is the pane the reader
   * is actually reading, so it matches what the percent is supposed to mean.
   */
  const persistScrollProgress = useCallback((percent: number, initial = false) => {
    if (scrollDbTimerRef.current) clearTimeout(scrollDbTimerRef.current)
    const save = () => {
      scrollDbTimerRef.current = null
      pendingScrollSaveRef.current = null
      const now = Date.now()
      // `initial` is the post-mount fit check, taken before the reader
      // scrolled: same raise-only rule as handlePageProgress's initial report.
      // One transaction, so the read-then-write is queued at once (KAN-434).
      db.transaction('rw', db.sections, async () => {
        if (initial) {
          const s = await db.sections.get(sectionId)
          if (percent <= (s?.scrollProgress ?? 0)) return
        }
        await db.sections.update(sectionId, { scrollProgress: percent, updatedAt: now })
      }).catch((err) => {
        console.error('Failed to save scroll progress:', err)
        if (!saveErrorShownRef.current) {
          saveErrorShownRef.current = true
          toast.warning('Could not save reading position. Your progress may not be preserved.')
        }
      })
      import('@/lib/services/sync-service').then(({ syncService }) => syncService.markDirty(), (err) => reportLazyImportError('sync-service markDirty import', err))
    }
    pendingScrollSaveRef.current = save
    scrollDbTimerRef.current = setTimeout(save, 500)
  }, [sectionId])

  const handlePageProgress = useCallback((page: number, totalPages: number, scrollPercent: number, initial = false) => {
    setSectionProgress(scrollPercent)
    setCurrentPage(page)
    // In side-by-side the text pane owns scrollProgress; the PDF pane only
    // records which page is on screen. Its percent is the wrong pane's, and it
    // only advances at page boundaries, so letting it write here would both
    // overwrite the text pane's value and make it coarse.
    const ownsScrollProgress = viewMode !== 'side-by-side'
    // Debounce the DB write — pdf-viewer's onPageProgress fires on every native scroll event (30-60/s)
    if (pageDbTimerRef.current) clearTimeout(pageDbTimerRef.current)
    const save = () => {
      pageDbTimerRef.current = null
      pendingPageSaveRef.current = null
      const base = { lastPageViewed: page, updatedAt: Date.now() }
      // `initial` is the viewer's own post-mount report, taken before the
      // reader scrolled. Let it raise a stored percent — that is how a
      // section short enough to fit without scrolling records 100 — but
      // never let it lower one saved by an earlier session or by text mode.
      db.transaction('rw', db.sections, async () => {
        const changes = !ownsScrollProgress
          ? base
          : initial
            ? await db.sections.get(sectionId).then(s =>
                scrollPercent > (s?.scrollProgress ?? 0) ? { ...base, scrollProgress: scrollPercent } : base)
            : { ...base, scrollProgress: scrollPercent }
        await db.sections.update(sectionId, changes)
      }).catch((err) => {
        console.error('Failed to save page progress:', err)
        if (!saveErrorShownRef.current) {
          saveErrorShownRef.current = true
          toast.warning('Could not save reading position. Your progress may not be preserved.')
        }
      })
      import('@/lib/services/sync-service').then(({ syncService }) => syncService.markDirty(), (err) => reportLazyImportError('sync-service markDirty import', err))
    }
    pendingPageSaveRef.current = save
    pageDbTimerRef.current = setTimeout(save, 500)
  }, [sectionId, viewMode])

  // Leaving the reader unmounts this page. Write any save still waiting on its
  // debounce instead of dropping it (KAN-434). The transaction opens
  // synchronously here, so it is queued ahead of the next page's reads.
  useEffect(() => () => {
    if (scrollDbTimerRef.current) clearTimeout(scrollDbTimerRef.current)
    if (pageDbTimerRef.current) clearTimeout(pageDbTimerRef.current)
    pendingScrollSaveRef.current?.()
    pendingPageSaveRef.current?.()
  }, [])

  const measureTextScroll = useCallback((initial: boolean) => {
    const el = textScrollRef.current
    if (!el) return
    const { scrollTop, scrollHeight, clientHeight } = el
    const maxScroll = scrollHeight - clientHeight
    const percent = maxScroll <= 0 ? 100 : Math.min(100, Math.round((scrollTop / maxScroll) * 100))
    setSectionProgress(percent)
    persistScrollProgress(percent, initial)
  }, [persistScrollProgress])

  const handleTextScroll = useCallback(() => measureTextScroll(false), [measureTextScroll])

  /**
   * Side-by-side text pane progress. Previously this only fed React state for
   * the toolbar readout, so an entire side-by-side session persisted nothing.
   */
  const handleSideBySideTextProgress = useCallback((percent: number) => {
    setSideBySideTextProgress(percent)
    persistScrollProgress(percent)
  }, [persistScrollProgress])

  // Track a flag so the effect can re-trigger once loading completes and the ref mounts
  const [textScrollReady, setTextScrollReady] = useState(false)

  // Use a callback ref to detect when the text scroll container mounts
  const textScrollCallbackRef = useCallback((node: HTMLDivElement | null) => {
    textScrollRef.current = node
    setTextScrollReady(!!node)
  }, [])

  // Check initial text scroll state when text view mounts (e.g. content fits without scrolling)
  // Gated on `textContentReady` like the restore effect: the skeleton and the
  // extraction-failed panel fit the pane, so measuring them would save 100.
  useEffect(() => {
    if (viewMode !== 'text') return
    if (!textScrollRef.current) return
    if (!textContentReady) return
    // Delay longer than scroll restore (300ms) to avoid overwriting restored position
    const timer = setTimeout(() => measureTextScroll(true), 600)
    return () => clearTimeout(timer)
  }, [viewMode, textScrollReady, textContentReady]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Keyboard shortcuts ──
  useShortcut('toggle-indicators', 'Toggle Element Labels', globalKeyOverrides['toggle-indicators'] || 'Ctrl+i', useCallback(() => {
    setShowIndicators(prev => !prev)
  }, []))

  useShortcut('view-pdf', 'PDF View', globalKeyOverrides['view-pdf'] || 'Ctrl+1', useCallback(() => {
    setViewMode('pdf')
  }, [setViewMode]))

  useShortcut('view-text', 'Text View', globalKeyOverrides['view-text'] || 'Ctrl+2', useCallback(() => {
    setViewMode('text')
  }, [setViewMode]))

  useShortcut('view-side-by-side', 'Side-by-Side View', globalKeyOverrides['view-side-by-side'] || 'Ctrl+3', useCallback(() => {
    setViewMode('side-by-side')
  }, [setViewMode]))

  useShortcut('toggle-line-numbers', 'Toggle Line Numbers', globalKeyOverrides['toggle-line-numbers'] || 'Ctrl+Shift+l', useCallback(() => {
    setShowLineNumbers(prev => !prev)
  }, []))

  useShortcut('toggle-sidebar', 'Toggle Sidebar', globalKeyOverrides['toggle-sidebar'] || 'Ctrl+[', useCallback(() => {
    setSidebarCollapsed(prev => !prev)
  }, []))

  useShortcut('prev-page', 'Previous Page', globalKeyOverrides['prev-page'] || 'Ctrl+ArrowLeft', goToPrevPage)
  useShortcut('next-page', 'Next Page', globalKeyOverrides['next-page'] || 'Ctrl+ArrowRight', goToNextPage)

  // Persist currentPage to DB.
  // Only write once currentPage has been reconciled for the section currently in the
  // route. During a section A->B navigation there are render passes where sectionId is
  // already B but currentPage still holds A's page (the reconcile effect's setCurrentPage
  // is async, and the loaded `section` object briefly still refers to A). Writing then
  // would clobber B's lastPageViewed with A's page and mark B dirty on every nav — and,
  // if it lost the race with loadData, reset B's saved position to its start page.
  // Depend on section?.id (not the whole object) so section-object churn from
  // refreshReadStatus/setSection no longer triggers redundant writes + markDirty.
  useEffect(() => {
    const loadedId = section?.id
    if (!loadedId || loadedId !== sectionId) return
    if (reconciledSectionId !== sectionId) return
    import('@/lib/db/database').then(({ db }) => {
      const now = Date.now()
      db.sections.update(sectionId, { lastPageViewed: currentPage, updatedAt: now }).catch((err) => {
        console.error('Failed to save current page:', err)
        if (!saveErrorShownRef.current) {
          saveErrorShownRef.current = true
          toast.warning('Could not save reading position. Your progress may not be preserved.')
        }
      })
      import('@/lib/services/sync-service').then(({ syncService }) => syncService.markDirty(), (err) => reportLazyImportError('sync-service markDirty import', err))
    }, reportPositionSaveImportError)
  }, [currentPage, sectionId, section?.id, reconciledSectionId, reportPositionSaveImportError])

  if (loading) {
    return <div className="flex justify-center py-20 text-muted-foreground">Loading...</div>
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4 px-4">
        <h2 className="text-xl font-semibold">Failed to load section</h2>
        <p className="text-muted-foreground text-center max-w-md">{error}</p>
        <div className="flex gap-2">
          <Button onClick={() => { refresh() }}>Retry</Button>
          <Button variant="outline" onClick={() => router.back()}>
            Go back
          </Button>
        </div>
      </div>
    )
  }

  if (!book || !section) {
    notFound()
  }

  return (
    <div className="flex flex-col h-screen">
      <ReaderToolbar
        bookId={bookId}
        bookTitle={book?.title}
        sectionTitle={section.title}
        isRead={section.isRead}
        sectionId={sectionId}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        readingMode={readingMode}
        onReadingModeChange={setReadingMode}
        onReadToggle={handleMarkedRead}
        onMarkedUnread={suppressAutoMark}
        sectionProgress={effectiveProgress}
        showIndicators={showIndicators}
        onToggleIndicators={() => setShowIndicators(prev => !prev)}
        syncScroll={syncScroll}
        onSyncScrollChange={setSyncScroll}
        currentPage={currentPage}
        totalSectionPages={viewMode === 'pdf' ? pdfOnlyTotalPages : totalSectionPages}
        startPage={startPage}
        onPrevPage={goToPrevPage}
        onNextPage={goToNextPage}
        canGoPrev={canGoPrev}
        canGoNext={canGoNext}
        showLineNumbers={showLineNumbers}
        onLineNumbersToggle={() => setShowLineNumbers(prev => !prev)}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={() => setSidebarCollapsed(prev => !prev)}
        format={book?.format}
      />
      <div className="flex flex-1 overflow-hidden">
        <SectionSidebar
          bookId={bookId}
          sections={chapterSections}
          currentSectionId={sectionId}
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed(prev => !prev)}
        />
        <div className="flex-1 overflow-hidden flex flex-col" ref={contentRef}>
          {/*
            EPUB books have no pdfBlob, so PDF + Side-by-Side viewers would
            crash. The toolbar hides those buttons, but shortcuts (Ctrl+1 etc.)
            could still flip viewMode — fall through to Text view in that case.
          */}
          {viewMode === 'pdf' && book.pdfBlob && (
            <div className="flex-1 flex flex-col overflow-hidden">
              <div className="flex-1 overflow-hidden flex flex-col">
                <PDFViewer
                  pdfBlob={book.pdfBlob}
                  startPage={section.startPage}
                  endPage={endPage}
                  readingMode={readingMode}
                  currentPage={currentPage}
                  onPageChange={handlePageChange}
                  onPageProgress={handlePageProgress}
                  scrollRef={pdfScrollRef}
                  enableTextCursor
                  textCursorRef={pdfCursorRef}
                  vimMode={vim.mode}
                  bookId={book.id}
                  bookTitle={book.title}
                  sectionTitle={section.title}
                />
              </div>
              <VimStatusBar mode={vim.mode} countBuffer={vim.countBuffer} enabled={true} flashMessage={yankFlash} />
            </div>
          )}
          {(viewMode === 'text' || !book.pdfBlob) && (
            <div className="flex-1 flex flex-col overflow-hidden">
              <div className="flex-1 flex overflow-hidden">
                <RelativeLineNumbers
                  scrollContainerRef={textScrollRef}
                  enabled={showLineNumbers}
                  cursorLine={cursorLine}
                  totalLines={totalVisualLines}
                  linePositions={linePositions}
                />
              <div className="flex-1 overflow-auto" ref={textScrollCallbackRef} onScroll={handleTextScroll}>
                {/^(table of )?contents$/i.test(section.title) && sectionText ? (
                  <TocViewer
                    bookId={bookId}
                    extractedText={sectionText}
                    sectionTitle={section.title}
                  />
                ) : nibDocument ? (
                  <NibTextViewer
                    ref={nibTextViewerRef}
                    nibDocument={nibDocument}
                    sectionTitle={section.title}
                    showIndicators={showIndicators}
                    scrollContainerRef={textScrollRef}
                    bookId={book.id}
                    bookTitle={book.title}
                    onCursorLineChange={handleCursorLineChange}
                    vimMode={vim.mode}
                  />
                ) : parseError && !sectionText ? (
                  <div className="flex flex-col items-center justify-center h-full text-muted-foreground p-8 gap-4">
                    <p className="text-center">Text extraction failed for this section. This may be a scanned or image-based PDF.</p>
                    <button
                      onClick={() => setViewMode('pdf')}
                      className="px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 transition-colors"
                    >
                      Switch to PDF View
                    </button>
                  </div>
                ) : !nibDocument && !parseError && (sectionText || section.richContent || book.pdfBlob) ? (
                  <NibTextViewerSkeleton />
                ) : (
                  <TextViewer text={sectionText} sectionTitle={section.title} />
                )}
              </div>
              </div>
              <VimStatusBar mode={vim.mode} countBuffer={vim.countBuffer} enabled={true} flashMessage={yankFlash} />
            </div>
          )}
          {viewMode === 'side-by-side' && book.pdfBlob && (
            <div className="flex-1 flex flex-col overflow-hidden">
              <div className="flex-1 overflow-hidden">
                <SideBySideViewer
                  pdfBlob={book.pdfBlob}
                  startPage={section.startPage}
                  endPage={effectiveEndPage}
                  text={sectionText}
                  nibDocument={nibDocument}
                  parseFailed={parseError}
                  sectionTitle={section.title}
                  readingMode={readingMode}
                  showIndicators={showIndicators}
                  currentPage={currentPage}
                  onPageChange={handlePageChange}
                  onPageProgress={handlePageProgress}
                  syncScroll={syncScroll}
                  nibTextViewerRef={nibTextViewerRef}
                  bookId={book.id}
                  bookTitle={book.title}
                  vimMode={vim.mode}
                  sectionEndPage={section.endPage}
                  showLineNumbers={showLineNumbers}
                  onTextScrollProgress={handleSideBySideTextProgress}
                  textContainerRef={textScrollRef}
                />
              </div>
              <VimStatusBar mode={vim.mode} countBuffer={vim.countBuffer} enabled={true} flashMessage={yankFlash} />
            </div>
          )}
        </div>
      </div>
      {showCelebration && book && (
        <BookCompleteCelebration
          bookTitle={book.title}
          onDismiss={handleCelebrationDismiss}
        />
      )}
    </div>
  )
}
