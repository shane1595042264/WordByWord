import { db } from '@/lib/db/database'

const RETRY_FALLBACK_MESSAGE = 'Failed to retry processing'

export type RetryProcessingResult = { ok: true } | { ok: false; message: string }

/**
 * The API emits two error shapes: `{ error: 'string' }` from the route's own
 * c.json() branches and `{ error: { code, message, status } }` from AppError via
 * the global handler. Read whichever one came back so the user sees the real
 * reason (e.g. a retry that collided with an in-flight job for the same file).
 */
async function retryErrorMessage(res: Response): Promise<string> {
  try {
    const body = await res.json()
    const err = body?.error
    if (typeof err === 'string' && err) return err
    if (typeof err?.message === 'string' && err.message) return err.message
  } catch {
    // Non-JSON body (proxy/gateway error page) — fall through to the generic message.
  }
  return RETRY_FALLBACK_MESSAGE
}

/**
 * Re-run a failed server processing job. Shared by the library card and the
 * book page so a failed upload can be retried from either (KAN-441).
 */
export async function retryServerProcessing(bookId: string, jobId: string): Promise<RetryProcessingResult> {
  try {
    const tokenRes = await fetch('/api/auth/token')
    if (!tokenRes.ok) return { ok: false, message: 'Session expired - please reload' }
    const { token } = await tokenRes.json()
    const apiUrl = process.env.NEXT_PUBLIC_API_URL || ''
    const res = await fetch(`${apiUrl}/processing/${jobId}/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!res.ok) {
      // A retry can lose to another user already processing the same
      // (content-addressed) file. The server explains that in the body — a
      // generic toast would leave the user thinking the book is permanently
      // broken (KAN-302).
      return { ok: false, message: await retryErrorMessage(res) }
    }
    // /retry supersedes the old job and starts a NEW one. Nothing else writes
    // books.jobId (sync pulls processingStatus only), so without this the card
    // polls, logs and cancels the dead job forever (KAN-347). Backend-managed
    // fields only, so no updatedAt bump / sync push — same as upload-dialog.tsx.
    const body = await res.json().catch(() => null)
    if (typeof body?.jobId === 'string') {
      await db.books.update(bookId, { processingStatus: 'processing', jobId: body.jobId })
    }
    return { ok: true }
  } catch (err) {
    console.error('Retry processing error:', err)
    return { ok: false, message: RETRY_FALLBACK_MESSAGE }
  }
}
