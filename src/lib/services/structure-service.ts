import { db } from '@/lib/db/database'
import type { Book } from '@/lib/db/models'

export interface ChapterStructure {
  title: string
  startPage: number
  endPage: number
  sections?: Array<{
    title: string
    startPage: number
    endPage: number
  }>
}

/**
 * Thrown when PUT /books/:id/structure returns 409 STALE_BOOK — another writer
 * (typically a second tab) touched the book after this client loaded it.
 */
export class StaleBookError extends Error {
  readonly name = 'StaleBookError'
  constructor(public currentUpdatedAt?: string) {
    super('Another device edited this book while you were editing. Reload to see the latest structure, then re-apply your changes.')
  }
}

/**
 * Build the message `page-strip-editor` shows in `tocError` when Process TOC fails, and
 * the toast a failed structure save shows (KAN-419: a bare `Save failed: 400` never said
 * which chapters overlap).
 *
 * The bare `AI suggest failed: ${status}` this replaces was a dead end after a 10-30s
 * wait — nothing told the user that an AI truncation is worth retrying with fewer TOC
 * pages. nibble-api's error handler always replies `{ error: { code, message, status } }`,
 * so prefer the server's own sentence and keep the status only as the fallback for a
 * body that isn't that envelope (a CDN/proxy error page, say). KAN-313.
 *
 * Since 2026-11-17 AI Suggest runs on the reader's own AI key (BYOK); a reader
 * without one gets 409 AI_KEY_REQUIRED, whose message already says to add a
 * key in Settings > AI. The admin-only 402 gate it replaced is gone.
 */
async function describeFailure(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => null) as { error?: { message?: unknown } } | null
  const message = body?.error?.message
  return typeof message === 'string' && message.trim()
    ? message
    : `${fallback}: ${res.status}`
}

export class StructureService {
  private async getToken(): Promise<string | null> {
    const res = await fetch('/api/auth/token')
    if (!res.ok) return null
    const { token } = await res.json()
    return token
  }

  private getApiUrl() {
    return process.env.NEXT_PUBLIC_API_URL || ''
  }

  /**
   * The optimistic-lock token must be a timestamp the SERVER issued. The local Book row's
   * `updatedAt` is a browser-clock value the server never sees (sync strips it), so passing
   * it in guaranteed a 409 for the legitimate single-tab writer — KAN-304. We read
   * `serverUpdatedAt` instead, which sync populates straight from books.updatedAt.
   *
   * Undefined (client hasn't synced since the KAN-304 deploy) means no token is sent and the
   * server falls through to its existing best-effort overwrite path.
   */
  private async getLockToken(bookRemoteId: string): Promise<string | undefined> {
    const local = await db.books.where('remoteId').equals(bookRemoteId).first()
    return local?.serverUpdatedAt ? new Date(local.serverUpdatedAt).toISOString() : undefined
  }

  /**
   * Store the timestamp the save returned so an immediate second save isn't rejected,
   * plus the last-accessed section the server moved onto a new section id. Without the
   * latter a dirty local row pushes the dead id straight back (KAN-435).
   */
  private async storeSaveResult(bookRemoteId: string, data: Record<string, unknown> | undefined) {
    const local = await db.books.where('remoteId').equals(bookRemoteId).first()
    if (!local) return
    const changes: Partial<Book> = {}
    const ms = typeof data?.updatedAt === 'string' ? new Date(data.updatedAt).getTime() : NaN
    if (Number.isFinite(ms)) changes.serverUpdatedAt = ms
    if (typeof data?.lastAccessedSectionId === 'string') {
      changes.lastAccessedSectionId = data.lastAccessedSectionId
      changes.lastAccessedScrollProgress = typeof data.lastAccessedScrollProgress === 'number'
        ? Math.round(data.lastAccessedScrollProgress * 100) // 0-1 → 0-100
        : 0
      changes.lastAccessedWordIndex = typeof data.lastAccessedWordIndex === 'number' ? data.lastAccessedWordIndex : null
    }
    if (Object.keys(changes).length > 0) await db.books.update(local.id, changes)
  }

  private async putStructure(
    bookRemoteId: string,
    chapters: ChapterStructure[],
    expectedUpdatedAt: string | undefined,
    token: string,
  ) {
    const res = await fetch(`${this.getApiUrl()}/books/${bookRemoteId}/structure`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(
        expectedUpdatedAt ? { chapters, expectedUpdatedAt } : { chapters },
      ),
    })
    if (res.status === 409) {
      const body = await res.json().catch(() => null) as { error?: string; currentUpdatedAt?: string } | null
      if (body?.error === 'STALE_BOOK') return { stale: true as const, currentUpdatedAt: body.currentUpdatedAt }
    }
    if (!res.ok) throw new Error(await describeFailure(res, 'Save failed'))
    return { stale: false as const, data: await res.json() }
  }

  async saveStructure(bookRemoteId: string, chapters: ChapterStructure[]) {
    const token = await this.getToken()
    if (!token) throw new Error('Not authenticated')

    const first = await this.putStructure(
      bookRemoteId, chapters, await this.getLockToken(bookRemoteId), token,
    )
    if (!first.stale) {
      await this.storeSaveResult(bookRemoteId, first.data)
      return first.data
    }

    // Stale token. Something bumped books.updatedAt since our last sync — another device,
    // or one of this app's own non-sync writes. Pull once to converge serverUpdatedAt and
    // retry exactly once, so the user doesn't lose the divider layout they just built.
    // A plain sync() is a no-op skip while another sync is running, which would leave the
    // stale token in place and turn the retry into a false StaleBookError (KAN-360).
    const { syncService } = await import('@/lib/services/sync-service')
    await syncService.syncAfterInFlight().catch(() => { /* fall through to the retry with what we have */ })

    const retryToken = await this.getLockToken(bookRemoteId)
    const second = await this.putStructure(bookRemoteId, chapters, retryToken, token)
    if (second.stale) throw new StaleBookError(second.currentUpdatedAt)
    await this.storeSaveResult(bookRemoteId, second.data)
    return second.data
  }

  async suggestFromTOC(bookRemoteId: string, tocPages: number[]) {
    const token = await this.getToken()
    if (!token) throw new Error('Not authenticated')
    const res = await fetch(`${this.getApiUrl()}/books/${bookRemoteId}/suggest-structure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tocPages }),
    })
    if (!res.ok) throw new Error(await describeFailure(res, 'AI suggest failed'))
    return res.json()
  }
}
