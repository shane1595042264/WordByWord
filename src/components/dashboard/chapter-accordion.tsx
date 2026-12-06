'use client'

import { useState, useMemo, useCallback } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { ChevronRightIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { ChapterWithSections } from '@/hooks/use-book-detail'
import { toProgressPercentage } from '@/lib/progress-percentage'
import type { Divider } from '@/components/editor/page-strip-editor'

interface ChapterAccordionProps {
  bookId: string
  chapters: ChapterWithSections[]
  pdfBlob?: Blob
  bookRemoteId?: string
  totalBookPages?: number
  searchQuery?: string
}

interface ChapterGroup {
  // Stable identity for React keys and expansion state. Titles are NOT unique --
  // two standalone chapters can legitimately share one -- so never key on title.
  key: string
  title: string
  chapters: ChapterWithSections[]
  progress: { read: number; total: number; percentage: number }
  // Set while searching when only the group's own title matched. Its chapters are
  // then shown whole, so they must not filter their sections by the query (KAN-375).
  titleOnlyMatch?: boolean
}

// Group chapters by their prefix (Part > Chapter structure)
// "Part 1 > Chapter 2" -> group "Part 1", child "Chapter 2"
// "Preface" (no >) -> standalone group
//
// Prefixed chapters sharing a prefix accumulate into one group. Standalone chapters
// are keyed by chapter id instead of title, so a repeated flat title -- or a flat
// title equal to another chapter's prefix -- can no longer overwrite an existing
// entry and silently drop chapters.
export function buildChapterGroups(chapters: ChapterWithSections[]): ChapterGroup[] {
  const groupMap = new Map<string, { title: string; chapters: ChapterWithSections[] }>()

  for (const ch of chapters) {
    const sepIdx = ch.title.indexOf(' > ')
    if (sepIdx > 0) {
      const groupTitle = ch.title.substring(0, sepIdx)
      const key = `p:${groupTitle}`
      const entry = groupMap.get(key) || { title: groupTitle, chapters: [] }
      // Create a copy with the shortened title
      entry.chapters.push({
        ...ch,
        title: ch.title.substring(sepIdx + 3), // strip "Part 1 > " prefix
      })
      groupMap.set(key, entry)
    } else {
      // Standalone chapter (no >)
      groupMap.set(`s:${ch.id}`, { title: ch.title, chapters: [ch] })
    }
  }

  const result: ChapterGroup[] = []
  for (const [key, entry] of groupMap) {
    const chs = entry.chapters
    const read = chs.reduce((sum, c) => sum + c.progress.read, 0)
    const total = chs.reduce((sum, c) => sum + c.progress.total, 0)
    // Weight each chapter's percentage by its section count for accurate partial progress
    const weightedSum = chs.reduce((sum, c) => sum + c.progress.percentage * c.progress.total, 0)
    result.push({
      key,
      title: entry.title,
      chapters: chs,
      progress: { read, total, percentage: toProgressPercentage(total > 0 ? weightedSum / total : 0, read, total) },
    })
  }
  return result
}

// Rebuild the segments of a page range from the dividers the editor returned. Each
// divider names the segment that STARTS at its page, so divider i-1 titles segment i.
//
// Segment 0 has no divider of its own: whatever starts at rangeStart is filtered out
// of existingDividers and the editor never shows it. Carry its current title through
// instead of stamping a placeholder over it. `fallback` is used only when nothing
// existing covers rangeStart, not as a rename.
function buildSegmentsFromDividers(
  rangeStart: number,
  rangeEnd: number,
  existing: Array<{ title: string; startPage: number }>,
  fallback: string,
  dividers: Divider[]
): Array<{ title: string; startPage: number; endPage: number }> {
  // Take the title from the item that actually covers rangeStart and is therefore
  // absent from the dividers: the latest one starting at or before rangeStart.
  // Scanning rather than reading existing[0] because callers sort by `order`, which
  // is not guaranteed to track page order. Picking the globally lowest startPage
  // instead would, for a range whose items all start after its first page, copy a
  // title that is also a divider and duplicate it.
  let openingTitle = ''
  let openingStart = -Infinity
  for (const item of existing) {
    if (item.startPage <= rangeStart && item.startPage > openingStart) {
      openingStart = item.startPage
      openingTitle = item.title
    }
  }
  const firstTitle = openingTitle || fallback

  // A divider at or before rangeStart, past rangeEnd, or on a page another divider
  // already holds would close a segment before it opens (startPage > endPage), which
  // the structure PUT rejects with a 400 (KAN-388). Drop those; first title wins.
  const sorted = [...dividers]
    .filter(d => d.page > rangeStart && d.page <= rangeEnd)
    .sort((a, b) => a.page - b.page)
    .filter((d, i, arr) => i === 0 || d.page !== arr[i - 1].page)
  const segments: Array<{ title: string; startPage: number; endPage: number }> = []
  let cs = rangeStart
  for (let i = 0; i < sorted.length; i++) {
    segments.push({
      title: i === 0 ? firstTitle : sorted[i - 1].title,
      startPage: cs,
      endPage: sorted[i].page - 1,
    })
    cs = sorted[i].page
  }
  segments.push({
    title: sorted.length > 0 ? sorted[sorted.length - 1].title : firstTitle,
    startPage: cs,
    endPage: rangeEnd,
  })
  return segments
}

// Rebuild a chapter's sections from the Divide Sections editor. 'Section 1' is a
// fallback for a chapter that has no sections yet.
export function buildSectionsFromDividers(
  chapter: Pick<ChapterWithSections, 'startPage' | 'endPage' | 'sections'>,
  dividers: Divider[]
): Array<{ title: string; startPage: number; endPage: number }> {
  return buildSegmentsFromDividers(chapter.startPage, chapter.endPage, chapter.sections, 'Section 1', dividers)
}

// Rebuild a book's chapters from the Reorganize Chapters editor. When chapter 1
// starts after page 1 it is itself a divider, so the pages before it are front
// matter and must not reuse its title.
export function buildChaptersFromDividers(
  chapters: Array<{ title: string; startPage: number }>,
  totalPages: number,
  dividers: Divider[]
): Array<{ title: string; startPage: number; endPage: number }> {
  const fallback = dividers.length > 0 ? 'Front Matter' : 'Chapter 1'
  return buildSegmentsFromDividers(1, totalPages, chapters, fallback, dividers)
}

// The structure PUT's per-chapter section cap (nibble-api chapterItemSchema).
const MAX_SECTIONS_PER_CHAPTER = 200

type PageRange = { title: string; startPage: number; endPage: number }

// Carry the book's existing sections into the chapters Reorganize rebuilt. The PUT
// turns a chapter sent without sections into ONE section spanning it, and only a
// section with an unchanged page range keeps its extracted text (KAN-352), so
// sending bare chapters wiped every chapter's split and text (KAN-394).
//
// A chapter whose range is unchanged gets its own sections back verbatim, as Divide
// Sections sends untouched chapters: AI layouts can hold same-page or out-of-range
// sections, and rewriting any of them would cost that section its text. A changed
// chapter takes the sections of the old chapters it overlaps, clamped to its range,
// plus a section named after the chapter for any pages none of them cover. A chapter
// with nothing to take, or one that would exceed the PUT's section cap, is sent bare.
export function attachSectionsToChapters(
  rebuilt: PageRange[],
  oldChapters: Array<PageRange & { sections: PageRange[] }>
): Array<PageRange & { sections?: PageRange[] }> {
  const strip = (s: PageRange): PageRange => ({ title: s.title, startPage: s.startPage, endPage: s.endPage })
  const byPage = [...oldChapters].sort((a, b) => a.startPage - b.startPage)

  return rebuilt.map(ch => {
    const same = oldChapters.find(o => o.startPage === ch.startPage && o.endPage === ch.endPage && o.sections.length > 0)
    let sections: PageRange[]
    if (same) {
      sections = same.sections.map(strip)
    } else {
      const clamped = byPage
        .filter(o => o.startPage <= ch.endPage && o.endPage >= ch.startPage)
        .flatMap(o => o.sections)
        .map(s => ({ title: s.title, startPage: Math.max(s.startPage, ch.startPage), endPage: Math.min(s.endPage, ch.endPage) }))
        .filter(s => s.startPage <= s.endPage)
      if (clamped.length === 0) return ch
      const gaps: PageRange[] = []
      let cursor = ch.startPage
      for (const s of [...clamped].sort((a, b) => a.startPage - b.startPage)) {
        if (s.startPage > cursor) gaps.push({ title: ch.title, startPage: cursor, endPage: s.startPage - 1 })
        cursor = Math.max(cursor, s.endPage + 1)
      }
      if (cursor <= ch.endPage) gaps.push({ title: ch.title, startPage: cursor, endPage: ch.endPage })
      // Stable sort: sections sharing a start page keep their original order.
      sections = [...clamped, ...gaps].sort((a, b) => a.startPage - b.startPage)
    }
    if (sections.length > MAX_SECTIONS_PER_CHAPTER) return ch
    return { ...ch, sections }
  })
}

export function ChapterAccordion({ bookId, chapters, pdfBlob, bookRemoteId, totalBookPages, searchQuery }: ChapterAccordionProps) {
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null)
  const [expandedChapter, setExpandedChapter] = useState<string | null>(null)
  const [dividingChapter, setDividingChapter] = useState<ChapterWithSections | null>(null)

  const query = (searchQuery || '').trim().toLowerCase()
  const isSearching = query.length > 0

  // Every match opens while searching, but the user can still collapse one. Those
  // collapses live apart from expandedChapter/expandedGroup, so they never leak into
  // the accordion left behind when the search is cleared, and a new query (or a
  // cleared one) opens every match again (KAN-440).
  const [searchCollapsed, setSearchCollapsed] = useState<{ query: string; ids: ReadonlySet<string> }>(
    () => ({ query, ids: new Set() })
  )
  if (searchCollapsed.query !== query) setSearchCollapsed({ query, ids: new Set() })
  const toggleSearchCollapsed = (id: string) => setSearchCollapsed(prev => {
    const ids = new Set(prev.query === query ? prev.ids : [])
    if (!ids.delete(id)) ids.add(id)
    return { query, ids }
  })
  const isChapterExpanded = (id: string) =>
    isSearching ? !searchCollapsed.ids.has(`c:${id}`) : expandedChapter === id
  const toggleChapter = (id: string) => {
    if (isSearching) toggleSearchCollapsed(`c:${id}`)
    else setExpandedChapter(expandedChapter === id ? null : id)
  }
  const isGroupExpanded = (key: string) =>
    isSearching ? !searchCollapsed.ids.has(`g:${key}`) : expandedGroup === key
  const toggleGroup = (key: string) => {
    if (isSearching) toggleSearchCollapsed(`g:${key}`)
    else setExpandedGroup(expandedGroup === key ? null : key)
  }
  const groups = useMemo(() => buildChapterGroups(chapters), [chapters])

  // If no nesting needed (no > in any title), render flat like before. Read this off
  // the titles rather than off group shape: grouping no longer collapses repeated flat
  // titles, and a book of same-titled standalone chapters must stay on the flat path.
  const hasNesting = chapters.some(ch => ch.title.indexOf(' > ') > 0)
  const handleSaveSections = useCallback(async (chapter: ChapterWithSections, dividers: Divider[]) => {
    if (!bookRemoteId || !totalBookPages) return
    const { StructureService, StaleBookError } = await import('@/lib/services/structure-service')
    const svc = new StructureService()

    const sections = buildSectionsFromDividers(chapter, dividers)

    // Build full book structure with sections for this chapter
    const fullChapters = chapters.map(ch => {
      const base = { title: ch.title, startPage: ch.startPage, endPage: ch.endPage }
      if (ch.id === chapter.id) {
        return { ...base, sections }
      }
      // Preserve existing sections for other chapters
      if (ch.sections.length > 0) {
        return {
          ...base,
          sections: ch.sections.map(s => ({ title: s.title, startPage: s.startPage, endPage: s.endPage })),
        }
      }
      return base
    })

    try {
      await svc.saveStructure(bookRemoteId, fullChapters)
    } catch (err) {
      if (err instanceof StaleBookError) {
        toast.error(err.message)
      } else {
        toast.error(err instanceof Error ? err.message : 'Failed to save sections')
      }
      return
    }
    const { syncService } = await import('@/lib/services/sync-service')
    syncService.markDirty()
    // A plain sync() skips while another is in flight, leaving the old sections on screen (KAN-360).
    await syncService.syncAfterInFlight()
    setDividingChapter(null)
    // Trigger a page refresh
    window.dispatchEvent(new CustomEvent('nibble:sync-complete'))
  }, [bookRemoteId, totalBookPages, chapters])
  const divideDialog = dividingChapter && pdfBlob && bookRemoteId && totalBookPages ? (() => {
    const PageStripEditor = require('@/components/editor/page-strip-editor').PageStripEditor
    const existingDividers: Divider[] = dividingChapter.sections
      .filter(s => s.startPage > dividingChapter.startPage)
      .map(s => ({ page: s.startPage, title: s.title }))

    return (
      <Dialog open={!!dividingChapter} onOpenChange={(open) => { if (!open) setDividingChapter(null) }}>
        <DialogContent className="max-w-[95vw] sm:max-w-[95vw] max-h-[80vh] overflow-hidden" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Divide Sections: {dividingChapter.title}</DialogTitle>
          </DialogHeader>
          <PageStripEditor
            pdfBlob={pdfBlob}
            startPage={dividingChapter.startPage}
            endPage={dividingChapter.endPage}
            totalBookPages={totalBookPages}
            bookRemoteId={bookRemoteId}
            existingDividers={existingDividers}
            level="section"
            onSave={async (dividers: Divider[]) => {
              await handleSaveSections(dividingChapter, dividers)
            }}
            onClose={() => setDividingChapter(null)}
          />
        </DialogContent>
      </Dialog>
    )
  })() : null

  // Filter chapters based on search query
  const filteredChapters = useMemo(() => {
    if (!isSearching) return chapters
    return chapters.filter(ch => {
      const chapterMatches = ch.title.toLowerCase().includes(query)
      const sectionMatches = ch.sections.some(s => s.title.toLowerCase().includes(query))
      return chapterMatches || sectionMatches
    })
  }, [chapters, query, isSearching])

  // Filter groups for search. Must sit above the !hasNesting early return so
  // hook count stays stable when chapters flip between flat and nested formats.
  const filteredGroups = useMemo(() => {
    if (!isSearching) return groups
    return groups
      .map((group): ChapterGroup | null => {
        const filteredChs = group.chapters.filter(ch => {
          const chapterMatches = ch.title.toLowerCase().includes(query)
          const sectionMatches = ch.sections.some(s => s.title.toLowerCase().includes(query))
          return chapterMatches || sectionMatches
        })
        if (filteredChs.length === 0 && !group.title.toLowerCase().includes(query)) return null
        const read = filteredChs.reduce((sum, c) => sum + c.progress.read, 0)
        const total = filteredChs.reduce((sum, c) => sum + c.progress.total, 0)
        const weightedSum = filteredChs.reduce((sum, c) => sum + c.progress.percentage * c.progress.total, 0)
        return {
          ...group,
          chapters: filteredChs.length > 0 ? filteredChs : group.chapters,
          progress: filteredChs.length > 0 ? { read, total, percentage: toProgressPercentage(total > 0 ? weightedSum / total : 0, read, total) } : group.progress,
          titleOnlyMatch: filteredChs.length === 0,
        }
      })
      .filter((g): g is ChapterGroup => g !== null)
  }, [groups, query, isSearching])

  if (!hasNesting) {
    // Flat rendering (no groups)
    return (
      <div className="space-y-2">
        {filteredChapters.map(chapter => (
          <FlatChapter key={chapter.id} bookId={bookId} chapter={chapter}
            expanded={isChapterExpanded(chapter.id)}
            onToggle={() => toggleChapter(chapter.id)}
            canDivide={!!pdfBlob && !!bookRemoteId}
            onDivide={() => setDividingChapter(chapter)}
            searchQuery={query}
          />
        ))}
        {filteredChapters.length === 0 && isSearching && (
          <p className="text-sm text-muted-foreground py-4 text-center">No chapters or sections match your search.</p>
        )}
        {divideDialog}
      </div>
    )
  }
  // Nested rendering (groups > chapters > sections)
  return (
    <div className="space-y-2">
      {divideDialog}
      {filteredGroups.map(group => {
        const groupExpanded = isGroupExpanded(group.key)
        const isSingleChapter = group.chapters.length === 1 && group.chapters[0].title === group.title
        const childQuery = group.titleOnlyMatch ? '' : query

        if (isSingleChapter) {
          // Standalone chapter — render flat
          return (
            <FlatChapter key={group.key} bookId={bookId} chapter={group.chapters[0]}
              expanded={isChapterExpanded(group.chapters[0].id)}
              onToggle={() => toggleChapter(group.chapters[0].id)}
              canDivide={!!pdfBlob && !!bookRemoteId}
              onDivide={() => setDividingChapter(group.chapters[0])}
              searchQuery={query}
            />
          )
        }

        return (
          <div key={group.key} className="border rounded-lg">
            {/* Group header */}
            <button
              onClick={() => toggleGroup(group.key)}
              aria-expanded={groupExpanded}
              className="w-full flex items-center justify-between p-4 hover:bg-muted/50 transition-colors"
            >
              <div className="flex items-center gap-3">
                <ChevronRightIcon className={`size-4 shrink-0 text-muted-foreground transition-transform ${groupExpanded ? 'rotate-90' : ''}`} aria-hidden="true" />
                <span className="text-sm font-semibold">
                  {isSearching ? <HighlightText text={group.title} query={query} /> : group.title}
                </span>
                <Badge variant="outline" className="text-xs">
                  {group.progress.read}/{group.progress.total}
                </Badge>
              </div>
              <div className="flex items-center gap-3">
                <Progress value={group.progress.percentage} className="w-24 h-2" />
                <span className="text-xs text-muted-foreground w-8">{group.progress.percentage}%</span>
              </div>
            </button>

            {/* Child chapters */}
            {groupExpanded && (
              <div className="px-3 pb-3 space-y-1">
                {group.chapters.map(chapter => (
                  <FlatChapter key={chapter.id} bookId={bookId} chapter={chapter} nested
                    expanded={isChapterExpanded(chapter.id)}
                    onToggle={() => toggleChapter(chapter.id)}
                    canDivide={!!pdfBlob && !!bookRemoteId}
                    onDivide={() => setDividingChapter(chapter)}
                    searchQuery={childQuery}
                  />
                ))}
              </div>
            )}
          </div>
        )
      })}
      {filteredGroups.length === 0 && isSearching && (
        <p className="text-sm text-muted-foreground py-4 text-center">No chapters or sections match your search.</p>
      )}
    </div>
  )
}

function HighlightText({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>
  const idx = text.toLowerCase().indexOf(query.toLowerCase())
  if (idx === -1) return <>{text}</>
  return (
    <>
      {text.substring(0, idx)}
      <mark className="bg-highlight/45 text-foreground rounded-sm px-0.5">{text.substring(idx, idx + query.length)}</mark>
      {text.substring(idx + query.length)}
    </>
  )
}

function FlatChapter({ bookId, chapter, expanded, onToggle, nested, canDivide, onDivide, searchQuery }: {
  bookId: string
  chapter: ChapterWithSections
  expanded: boolean
  onToggle: () => void
  nested?: boolean
  canDivide?: boolean
  onDivide?: () => void
  searchQuery?: string
}) {
  const isSearching = !!searchQuery
  // When searching, only show matching sections (or all sections if the chapter title itself matches)
  const visibleSections = useMemo(() => {
    if (!searchQuery) return chapter.sections
    const chapterTitleMatches = chapter.title.toLowerCase().includes(searchQuery)
    if (chapterTitleMatches) return chapter.sections
    return chapter.sections.filter(s => s.title.toLowerCase().includes(searchQuery))
  }, [chapter, searchQuery])

  return (
    <div className={`border rounded-lg ${nested ? 'border-border/50' : ''}`}>
      <div className="flex items-center">
        <button
          onClick={onToggle}
          aria-expanded={expanded}
          className="flex-1 flex items-center justify-between p-3 hover:bg-muted/50 transition-colors"
        >
          <div className="flex items-center gap-3">
            <ChevronRightIcon className={`size-4 shrink-0 text-muted-foreground transition-transform ${expanded ? 'rotate-90' : ''}`} aria-hidden="true" />
            <span className={`text-sm ${nested ? '' : 'font-medium'}`}>
              {isSearching ? <HighlightText text={chapter.title} query={searchQuery} /> : chapter.title}
            </span>
            <Badge variant="outline" className="text-xs">
              {chapter.progress.read}/{chapter.progress.total}
            </Badge>
          </div>
          <div className="flex items-center gap-3">
            <Progress value={chapter.progress.percentage} className="w-24 h-2" />
            <span className="text-xs text-muted-foreground w-8">{chapter.progress.percentage}%</span>
          </div>
        </button>
        {canDivide && onDivide && (
          <Button
            size="xs"
            variant="ghost"
            className="mr-2 text-muted-foreground"
            onClick={(e) => { e.stopPropagation(); onDivide() }}
            title="Divide into sections"
          >
            Divide
          </Button>
        )}
      </div>
      {expanded && (
        <div className="px-4 pb-3 space-y-1">
          {visibleSections.length === 0 ? (
            <p className="text-sm text-muted-foreground py-2">No sections yet.</p>
          ) : (
            visibleSections.map(section => (
              <Link
                key={section.id}
                href={`/book/${bookId}/read/${section.id}`}
                className="flex items-center justify-between py-2 px-3 rounded hover:bg-muted/50 transition-colors"
              >
                <div className="flex items-center gap-2">
                  <div className={`w-2 h-2 rounded-full ${section.isRead ? 'bg-primary' : (section.scrollProgress && section.scrollProgress > 0) ? 'bg-highlight' : 'bg-muted-foreground/30'}`} aria-hidden="true" />
                  <span className="sr-only">{section.isRead ? 'Read: ' : (section.scrollProgress && section.scrollProgress > 0) ? 'In progress: ' : 'Unread: '}</span>
                  <span className="text-sm">
                    {isSearching ? <HighlightText text={section.title} query={searchQuery} /> : section.title}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {!section.isRead && section.scrollProgress != null && section.scrollProgress > 0 && (
                    <span className="text-xs text-muted-foreground">{Math.round(section.scrollProgress)}%</span>
                  )}
                  <span className="text-xs text-muted-foreground">p.{section.startPage}-{section.endPage}</span>
                </div>
              </Link>
            ))
          )}
        </div>
      )}
    </div>
  )
}
