'use client'

import { use, useState, useEffect, useCallback, useRef, useTransition } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { ArrowLeftIcon, ArrowRightIcon, PencilIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { AppHeader } from '@/components/app-header'
import { TypographicCover } from '@/components/library/typographic-cover'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useBookDetail } from '@/hooks/use-book-detail'
import { ProgressDrilldown } from '@/components/dashboard/progress-drilldown'
import { ProcessButton } from '@/components/dashboard/process-button'
import { retryServerProcessing } from '@/lib/services/processing-retry'
import { BOOK_FIELD_MAX, capBookField } from '@/lib/book-field-limits'
import { attachSectionsToChapters, buildChaptersFromDividers } from '@/components/dashboard/chapter-accordion'
import type { Divider } from '@/components/editor/page-strip-editor'

export default function BookDashboardPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params)
  const { book, loading, error, refresh } = useBookDetail(id)
  const [editing, setEditing] = useState(false)
  const [editTitle, setEditTitle] = useState('')
  const [editAuthor, setEditAuthor] = useState('')
  const [saving, setSaving] = useState(false)
  const [generatingCover, setGeneratingCover] = useState(false)
  const [showChapterEditor, setShowChapterEditor] = useState(false)
  const [coverError, setCoverError] = useState(false)
  const [retrying, setRetrying] = useState(false)

  // Reset cover error state when the URL changes so sync recoveries re-attempt the load
  useEffect(() => {
    setCoverError(false)
  }, [book?.coverImage])

  const handleGenerateCover = useCallback(async () => {
    if (!book) return
    setGeneratingCover(true)
    try {
      const { generateCover } = await import('@/lib/services/cover-service')
      const outcome = await generateCover(book)
      if (outcome === 'set') {
        refresh()
      } else if (outcome === 'unsynced') {
        toast.info("No cover found — this book hasn't synced yet, so its catalog cover can't be looked up")
      } else if (outcome === 'failed') {
        // A failed lookup isn't "no cover exists" — say so and keep Retry on screen.
        toast.error("Couldn't look up a cover — check your connection and try again", {
          duration: Infinity,
          action: { label: 'Retry', onClick: () => { void handleGenerateCoverRef.current() } },
        })
      } else {
        toast.info('No cover found for this book — keeping the generated cover')
      }
    } catch (err) {
      console.error('Failed to generate cover:', err)
      toast.error('Failed to generate cover')
    } finally {
      setGeneratingCover(false)
    }
  }, [book, refresh])
  // The Retry toast outlives this render; call the latest handler, not a stale book.
  const handleGenerateCoverRef = useRef(handleGenerateCover)
  useEffect(() => {
    handleGenerateCoverRef.current = handleGenerateCover
  }, [handleGenerateCover])

  const handleRetryProcessing = useCallback(async () => {
    if (!book?.jobId || retrying) return
    setRetrying(true)
    try {
      const result = await retryServerProcessing(book.id, book.jobId)
      if (result.ok) {
        refresh()
      } else {
        toast.error(result.message, { duration: 5000 })
      }
    } finally {
      setRetrying(false)
    }
  }, [book, retrying, refresh])

  const startEditing = useCallback(() => {
    if (!book) return
    setEditTitle(book.title)
    setEditAuthor(book.author)
    setEditing(true)
  }, [book])

  const cancelEditing = useCallback(() => {
    setEditing(false)
  }, [])

  const saveEdits = useCallback(async () => {
    if (!book) return
    // Only send fields that actually changed: passing an unchanged author fired the
    // catalog PUT on every rename, so an offline rename showed a false failure.
    const changes: { title?: string; author?: string } = {}
    // Capped to the server bound: an over-cap title was rejected by /sync on every
    // push, wedging the book's position sync (KAN-445).
    const title = capBookField(editTitle.trim() || book.title)
    const author = capBookField(editAuthor.trim())
    if (title !== book.title) changes.title = title
    if (author !== book.author) changes.author = author
    if (Object.keys(changes).length === 0) {
      setEditing(false)
      return
    }
    setSaving(true)
    try {
      const { BookRepository } = await import('@/lib/repositories')
      const bookRepo = new BookRepository()
      const result = await bookRepo.updateDetails(book.id, changes)
      if (result.backendSyncFailed) {
        // Nothing retries an author push on its own (/sync never carries author),
        // so offer the retry instead of promising one.
        const bookId = book.id
        const showAuthorSyncFailed = () => {
          toast.error('Author saved on this device — cloud sync failed', {
            // Retry is the only recovery path, so don't let it time out.
            duration: Infinity,
            action: {
              label: 'Retry',
              onClick: async () => {
                const retry = await bookRepo.retryAuthorPush(bookId)
                if (retry.backendSyncFailed) showAuthorSyncFailed()
                else toast.success('Author synced')
              },
            },
          })
        }
        showAuthorSyncFailed()
      }
    } catch (err) {
      console.error('Failed to save book details:', err)
      toast.error('Failed to save book details')
    } finally {
      setEditing(false)
      setSaving(false)
      refresh()
    }
  }, [book, editTitle, editAuthor, refresh])

  if (loading) {
    return (
      <div className="min-h-[100dvh]">
        <AppHeader current="library" />
        <main className="mx-auto max-w-5xl px-4 pt-10 sm:px-6" aria-busy="true">
          <span className="sr-only">Loading...</span>
          <div className="flex flex-col gap-8 sm:flex-row">
            <Skeleton className="aspect-[3/4] w-32 rounded-sm sm:w-44" />
            <div className="flex-1 space-y-3 pt-2">
              <Skeleton className="h-9 w-2/3" />
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="mt-6 h-12 w-full max-w-xs" />
            </div>
          </div>
        </main>
      </div>
    )
  }

  if (error) {
    return (
      <div className="min-h-[100dvh]">
        <AppHeader current="library" />
        <div role="alert" className="flex flex-col items-center justify-center min-h-[60vh] gap-4 px-4">
          <h2 className="font-display text-2xl font-semibold tracking-tight">Failed to load book</h2>
          <p className="text-muted-foreground text-center max-w-md">{error}</p>
          <div className="flex gap-2">
            <Button onClick={() => { refresh() }}>Try Again</Button>
            <Button variant="outline" asChild><Link href="/">Back to Library</Link></Button>
          </div>
        </div>
      </div>
    )
  }

  if (!book) {
    return (
      <div className="min-h-[100dvh]">
        <AppHeader current="library" />
        <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4 px-4 text-center">
          <h2 className="font-display text-2xl font-semibold tracking-tight">Book not found</h2>
          <p className="max-w-md text-muted-foreground">It may have been deleted, or it has not synced to this device yet.</p>
          <Button variant="outline" asChild><Link href="/">Back to Library</Link></Button>
        </div>
      </div>
    )
  }

  // Same numbers as the library card and the drilldown: partial scroll counts,
  // capped at 99% until every section is read (KAN-432).
  const { read: sectionsRead, total: sectionsTotal, percentage: percentRead } = book.progress

  // Continue Reading: prefer the last-accessed section (tracks actual reading position)
  // Falls back to the old heuristic (last read → first unread) for books without saved position
  const lastAccessedSection = book.lastAccessedSectionId
    ? book.allSections.find(s => s.id === book.lastAccessedSectionId)
    : null
  const lastReadSection = [...book.allSections]
    .filter(s => s.isRead)
    .sort((a, b) => (b.readAt ?? 0) - (a.readAt ?? 0))[0]
  const firstUnreadSection = book.allSections.find(s => !s.isRead)
  const continueSection = lastAccessedSection ?? lastReadSection ?? firstUnreadSection

  // Build URL with position restore params
  const continueSectionUrl = continueSection
    ? (() => {
        const base = `/book/${book.id}/read/${continueSection.id}`
        // Only include restore params if this is the last-accessed section
        if (lastAccessedSection && continueSection.id === lastAccessedSection.id) {
          const params = new URLSearchParams()
          if (book.lastAccessedScrollProgress != null) {
            params.set('sp', String(book.lastAccessedScrollProgress))
          }
          if (book.lastAccessedWordIndex != null) {
            params.set('wi', String(book.lastAccessedWordIndex))
          }
          const qs = params.toString()
          return qs ? `${base}?${qs}` : base
        }
        return base
      })()
    : null

  return (
    <div className="min-h-[100dvh]">
    <AppHeader current="library" />
    <main className="mx-auto max-w-5xl px-4 pb-24 pt-6 sm:px-6">
      <Link
        href="/"
        className="mb-8 inline-flex items-center gap-1.5 rounded-md text-sm text-muted-foreground transition-colors hover:text-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <ArrowLeftIcon aria-hidden="true" className="size-4" />
        Back to Library
      </Link>

      <div className="mb-12 flex flex-col items-center gap-8 sm:flex-row sm:items-start">
        <div className="relative flex aspect-[3/4] w-36 flex-shrink-0 items-center justify-center overflow-hidden rounded-sm bg-muted shadow-[0_2px_4px_oklch(0.22_0.04_170/0.12),0_22px_40px_-18px_oklch(0.22_0.04_170/0.6)] ring-1 ring-black/5 dark:ring-white/10 sm:w-44">
          {book.coverImage && !coverError ? (
            <img
              src={book.coverImage}
              alt={book.title}
              className="object-cover w-full h-full"
              onError={() => setCoverError(true)}
            />
          ) : book.coverImage && coverError ? (
            <TypographicCover title={book.title} author={book.author} size="lg" />
          ) : (
            <div className="absolute inset-0">
              <TypographicCover title={book.title} author={book.author} size="lg" />
              <div className="absolute inset-x-0 bottom-0 flex justify-center p-2">
              <Button
                size="xs"
                variant="outline"
                className="text-[11px] px-2 py-1 shadow-sm"
                disabled={generatingCover}
                onClick={handleGenerateCover}
              >
                {generatingCover ? 'Generating...' : 'Generate Cover'}
              </Button>
              </div>
            </div>
          )}
        </div>
        <div className="flex flex-col gap-2 flex-1 min-w-0 items-center sm:items-start text-center sm:text-left w-full sm:pt-1">
          {editing ? (
            <>
              <input
                type="text"
                value={editTitle}
                onChange={e => setEditTitle(e.target.value)}
                placeholder="Book title"
                maxLength={BOOK_FIELD_MAX}
                aria-label="Book title"
                className="font-display text-3xl font-semibold tracking-tight bg-transparent border-b-2 border-primary outline-none pb-1 w-full"
                autoFocus
                onKeyDown={e => { if (e.key === 'Enter') saveEdits(); if (e.key === 'Escape') cancelEditing() }}
              />
              <input
                type="text"
                value={editAuthor}
                onChange={e => setEditAuthor(e.target.value)}
                placeholder="Author"
                maxLength={BOOK_FIELD_MAX}
                aria-label="Author"
                className="text-muted-foreground bg-transparent border-b border-muted-foreground/30 focus:border-primary outline-none pb-1 w-full"
                onKeyDown={e => { if (e.key === 'Enter') saveEdits(); if (e.key === 'Escape') cancelEditing() }}
              />
              <div className="flex gap-2 mt-1">
                <Button size="sm" onClick={saveEdits} disabled={saving}>
                  {saving ? 'Saving...' : 'Save'}
                </Button>
                <Button size="sm" variant="outline" onClick={cancelEditing} disabled={saving}>
                  Cancel
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-start gap-2 group">
                <h1 className="font-display text-3xl font-semibold leading-[1.1] tracking-tight md:text-4xl">{book.title}</h1>
                <button
                  onClick={startEditing}
                  className="mt-2 shrink-0 rounded-md p-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity text-muted-foreground hover:bg-accent hover:text-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  aria-label="Edit book details"
                  title="Edit book details"
                >
                  <PencilIcon aria-hidden="true" className="size-4" />
                </button>
              </div>
              <p className="text-lg text-muted-foreground">{book.author || 'Unknown'}</p>
            </>
          )}
          <dl className="mt-2 flex flex-wrap justify-center gap-x-5 gap-y-1 text-sm text-muted-foreground sm:justify-start">
            <div className="flex gap-1.5"><dt className="sr-only">Pages</dt><dd><span className="font-medium tabular-nums text-foreground">{book.totalPages}</span> pages</dd></div>
            <div className="flex gap-1.5"><dt className="sr-only">Chapters</dt><dd><span className="font-medium tabular-nums text-foreground">{book.chapters.length}</span> chapters</dd></div>
            <div className="flex gap-1.5"><dt className="sr-only">Sections</dt><dd><span className="font-medium tabular-nums text-foreground">{book.allSections.length}</span> sections</dd></div>
          </dl>
          {sectionsTotal > 0 && (
            <div className="mt-3 w-full max-w-sm">
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-muted-foreground">
                  {book.completedAt ? 'Finished' : `${sectionsRead} of ${sectionsTotal} sections read`}
                </span>
                <span className="font-display text-lg font-semibold tabular-nums">{percentRead}%</span>
              </div>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div className="h-full rounded-full bg-primary transition-[width] duration-500" style={{ width: `${percentRead}%` }} />
              </div>
            </div>
          )}
          {continueSection && continueSectionUrl && (() => {
            // Use last-accessed scroll progress if this is the last-accessed section,
            // otherwise fall back to section's own scrollProgress
            const sectionProgress = (lastAccessedSection && continueSection.id === lastAccessedSection.id)
              ? (book.lastAccessedScrollProgress ?? continueSection.scrollProgress ?? 0)
              : (continueSection.isRead ? 100 : (continueSection.scrollProgress ?? 0))
            return (
              <Button asChild className="group/continue mt-5 w-full sm:max-w-sm flex items-center gap-3 h-auto py-3 pl-4 pr-3 text-left">
                <Link href={continueSectionUrl}>
                  <span className="flex min-w-0 flex-1 flex-col items-start gap-1">
                    <span className="text-sm font-semibold">Continue Reading</span>
                    <span className="text-xs opacity-80 truncate w-full text-left font-normal">{continueSection.title}</span>
                    <span className="mt-1 block h-1 w-full rounded-full bg-primary-foreground/25">
                      <span
                        className="block h-1 rounded-full bg-primary-foreground transition-[width]"
                        style={{ width: `${Math.min(100, Math.max(0, sectionProgress))}%` }}
                      />
                    </span>
                  </span>
                  <ArrowRightIcon aria-hidden="true" className="size-5 shrink-0 transition-transform group-hover/continue:translate-x-0.5 motion-reduce:transition-none" />
                </Link>
              </Button>
            )
          })()}
          {/* A failed or running server job owns this book, and a failed or
              cancelled one has no chapters: the client-side AI run would loop
              over nothing and mark it 'complete', losing the server Retry for
              good (KAN-441). Offer the server Retry, and the client-side run only
              when there are chapters for it to process. */}
          {book.jobId && book.processingStatus === 'error' && (
            <div className="mt-5 space-y-2">
              <p className="text-sm text-destructive">Processing failed.</p>
              <Button onClick={handleRetryProcessing} disabled={retrying} variant="secondary">
                {retrying ? 'Retrying...' : 'Retry processing'}
              </Button>
            </div>
          )}
          {book.jobId && book.processingStatus === 'processing' ? (
            <p className="mt-5 text-sm text-muted-foreground">Processing on the server...</p>
          ) : book.processingStatus !== 'complete' && book.chapters.length > 0 && (
            <ProcessButton bookId={book.id} totalChapters={book.chapters.length} onComplete={refresh} />
          )}
        </div>
      </div>

      <ProgressDrilldown book={book} onReorganize={book.totalPages > 0 && book.pdfBlob && book.remoteId ? () => setShowChapterEditor(true) : undefined} />

      {/* Chapter reorganize dialog */}
      <Dialog open={showChapterEditor} onOpenChange={setShowChapterEditor}>
        <DialogContent className="max-w-[95vw] sm:max-w-[95vw] max-h-[80vh] overflow-hidden" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Reorganize Chapters</DialogTitle>
          </DialogHeader>
          {showChapterEditor && book.pdfBlob && book.remoteId && (() => {
            // Lazy import to avoid SSR issues with pdf.js
            const PageStripEditor = require('@/components/editor/page-strip-editor').PageStripEditor
            const existingDividers: Divider[] = book.chapters
              .filter(ch => ch.startPage > 1)
              .map(ch => ({ page: ch.startPage, title: ch.title }))

            return (
              <PageStripEditor
                pdfBlob={book.pdfBlob}
                startPage={1}
                endPage={book.totalPages}
                totalBookPages={book.totalPages}
                bookRemoteId={book.remoteId!}
                existingDividers={existingDividers}
                level="chapter"
                onSave={async (dividers: Divider[]) => {
                  const { StructureService, StaleBookError } = await import('@/lib/services/structure-service')
                  const svc = new StructureService()
                  const finalChapters = attachSectionsToChapters(
                    buildChaptersFromDividers(book.chapters, book.totalPages, dividers),
                    book.chapters
                  )

                  try {
                    await svc.saveStructure(book.remoteId!, finalChapters)
                  } catch (err) {
                    if (err instanceof StaleBookError) {
                      toast.error(err.message)
                    } else {
                      toast.error(err instanceof Error ? err.message : 'Failed to save chapters')
                    }
                    return
                  }
                  // Force sync and refresh. Wait out any in-flight sync — a plain sync() would
                  // skip and refresh() would re-read the old chapters (KAN-360).
                  const { syncService } = await import('@/lib/services/sync-service')
                  syncService.markDirty()
                  await syncService.syncAfterInFlight()
                  setShowChapterEditor(false)
                  refresh()
                }}
                onClose={() => setShowChapterEditor(false)}
              />
            )
          })()}
        </DialogContent>
      </Dialog>
    </main>
    </div>
  )
}

