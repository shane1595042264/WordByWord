import type { Book } from '@/lib/db/models'

/**
 * - `set`: a cover was stored on the local book row
 * - `none`: the lookup ran and found nothing (no PDF render, catalog has no coverUrl)
 * - `unsynced`: no PDF render and the book has no remoteId, so the catalog can't be asked
 * - `failed`: the catalog lookup never completed (token, network or non-2xx) — retryable
 */
export type CoverOutcome = 'set' | 'none' | 'unsynced' | 'failed'

/**
 * Generate Cover on the book page. Try 1 renders page 1 of the local PDF blob; Try 2
 * asks the backend for the catalog (Google Books) cover. A failed lookup used to read
 * as "No cover available" and an unsynced book fetched /books/undefined/summary — KAN-427.
 */
export async function generateCover(book: Pick<Book, 'id' | 'remoteId' | 'pdfBlob'>): Promise<CoverOutcome> {
  if (book.pdfBlob) {
    const { PDFService } = await import('@/lib/services/pdf-service')
    const cover = await new PDFService().renderPageToImage(book.pdfBlob, 1, 1.5)
    if (cover) {
      const { db } = await import('@/lib/db/database')
      await db.books.update(book.id, { coverImage: cover, updatedAt: Date.now() })
      // Auto-sync will push coverUrl to backend on next sync cycle
      const { syncService } = await import('@/lib/services/sync-service')
      syncService.markDirty()
      return 'set'
    }
  }

  if (!book.remoteId) return 'unsynced'

  let data: { catalog?: { coverUrl?: string | null } | null }
  try {
    const tokenRes = await fetch('/api/auth/token')
    if (!tokenRes.ok) return 'failed'
    const { token } = await tokenRes.json()
    const apiUrl = process.env.NEXT_PUBLIC_API_URL || ''
    const res = await fetch(`${apiUrl}/books/${book.remoteId}/summary`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!res.ok) return 'failed'
    data = await res.json()
  } catch {
    return 'failed'
  }

  const coverUrl = data.catalog?.coverUrl
  if (!coverUrl) return 'none'
  const { db } = await import('@/lib/db/database')
  await db.books.update(book.id, { coverImage: coverUrl, updatedAt: Date.now() })
  return 'set'
}
