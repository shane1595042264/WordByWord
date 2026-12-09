'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { useSession } from 'next-auth/react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { ArrowLeftIcon } from 'lucide-react'
import { AppHeader } from '@/components/app-header'
import { TypographicCover } from '@/components/library/typographic-cover'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { syncService } from '@/lib/services/sync-service'

interface CatalogEntry {
  id: string
  title: string
  author: string | null
  description: string | null
  coverUrl: string | null
  isbn: string | null
  language: string | null
  totalPages: number | null
  userCount: number
  metadataSource: string
  createdAt: string
}

const PAGE_SIZE = 20

export default function MarketplacePage() {
  const { data: session, status } = useSession()
  const router = useRouter()
  const isAdmin = (session?.user as any)?.role === 'admin'
  const [catalog, setCatalog] = useState<CatalogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [adding, setAdding] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const searchRef = useRef(search)
  useEffect(() => { searchRef.current = search }, [search])
  // Page is read inside fetchCatalog via a ref so the callback stays stable and
  // never fetches a stale page after setPage.
  const pageRef = useRef(1)
  const abortRef = useRef<AbortController | null>(null)

  // Redirect non-admins. Gated on the resolved status so a still-loading session
  // is never mistaken for a signed-out one.
  useEffect(() => {
    if (status === 'authenticated' && !isAdmin) {
      router.push('/')
    }
  }, [status, isAdmin, router])

  const fetchCatalog = useCallback(async () => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const { signal } = controller

    setLoading(true)
    setError(null)
    try {
      const tokenRes = await fetch('/api/auth/token', { signal })
      if (!tokenRes.ok) {
        setError('Failed to authenticate. Please try again.')
        return
      }
      const { token } = await tokenRes.json()
      const apiUrl = process.env.NEXT_PUBLIC_API_URL || ''
      const currentSearch = searchRef.current
      const params = new URLSearchParams({
        page: String(pageRef.current),
        limit: String(PAGE_SIZE),
      })
      if (currentSearch) params.set('search', currentSearch)
      const res = await fetch(`${apiUrl}/admin/catalog?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      })
      if (!res.ok) {
        setError('Failed to load catalog. Please try again.')
        return
      }
      const data = await res.json()
      setCatalog(data.data || [])
      setTotal(typeof data.total === 'number' ? data.total : 0)
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return
      setError('Could not connect to the server. Please check your connection and try again.')
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (isAdmin) fetchCatalog()
  }, [isAdmin, fetchCatalog])

  useEffect(() => () => abortRef.current?.abort(), [])

  // Run a fresh search from page 1 (Search button / Enter). Keeps pageRef and
  // page state in sync before the fetch reads pageRef.
  const runSearch = useCallback(() => {
    pageRef.current = 1
    setPage(1)
    fetchCatalog()
  }, [fetchCatalog])

  const goToPage = useCallback((next: number) => {
    pageRef.current = next
    setPage(next)
    fetchCatalog()
  }, [fetchCatalog])

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  const addToShelf = async (catalogId: string) => {
    setAdding(catalogId)
    setMessage(null)
    try {
      const tokenRes = await fetch('/api/auth/token')
      if (!tokenRes.ok) {
        setMessage('Failed to authenticate. Please try again.')
        return
      }
      const { token } = await tokenRes.json()
      const apiUrl = process.env.NEXT_PUBLIC_API_URL || ''
      const res = await fetch(`${apiUrl}/admin/catalog/${catalogId}/add-to-shelf`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
      if (!res.ok) {
        setMessage('Failed to add book')
        return
      }
      const data = await res.json()
      if (data.alreadyExists) {
        setMessage('Book already in your library')
      } else {
        // The server is now processing the book (KAN-444). A normal sync pulls
        // cloud-only books down, so start one rather than waiting for the next.
        syncService.syncNow()
        setMessage('Book added to your library. It is being processed and will appear there shortly.')
      }
    } catch {
      setMessage('Failed to add book')
    } finally {
      setAdding(null)
    }
  }

  // The session is fetched client-side (bare SessionProvider, no middleware), so
  // status is 'loading' on every first paint. Show that as its own state instead of
  // falling through to the access-denied copy below.
  if (status === 'loading') {
    return <div className="flex justify-center py-20 text-muted-foreground" aria-busy="true">Loading...</div>
  }

  if (!isAdmin) {
    return <div className="flex justify-center py-20 text-muted-foreground">Admin access required</div>
  }

  return (
    <div className="min-h-[100dvh]">
    <AppHeader />
    <main className="mx-auto max-w-5xl px-4 pb-24 pt-6 sm:px-6">
      <Link
        href="/"
        className="mb-8 inline-flex items-center gap-1.5 rounded-md text-sm text-muted-foreground transition-colors hover:text-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <ArrowLeftIcon aria-hidden="true" className="size-4" />
        Back to Library
      </Link>
      <h1 className="mb-2 font-display text-4xl font-semibold tracking-tight md:text-5xl">Marketplace</h1>
      <p className="mb-8 text-muted-foreground">
        Archive of all books ever uploaded. Add any book to your shelf.
      </p>

      <div className="mb-8 flex gap-2">
        <Input
          placeholder="Search by title..."
          value={search}
          onChange={e => setSearch(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && runSearch()}
        />
        <Button onClick={runSearch}>Search</Button>
      </div>

      {message && (
        <div className="rounded-lg border p-3 mb-4 text-sm">{message}</div>
      )}

      {loading ? (
        <div className="text-muted-foreground py-10 text-center">Loading catalog...</div>
      ) : error ? (
        <div className="py-10 text-center space-y-3">
          <p className="text-destructive text-sm">{error}</p>
          <Button variant="outline" size="sm" onClick={fetchCatalog}>Retry</Button>
        </div>
      ) : catalog.length === 0 ? (
        <div className="text-muted-foreground py-10 text-center">No books in catalog</div>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {catalog.map(entry => (
              <CatalogCard
                key={entry.id}
                entry={entry}
                adding={adding === entry.id}
                onAdd={() => addToShelf(entry.id)}
              />
            ))}
          </div>
          {totalPages > 1 && (
            <div className="flex items-center justify-center gap-4 mt-6">
              <Button
                variant="outline"
                size="sm"
                disabled={page <= 1}
                onClick={() => goToPage(page - 1)}
              >
                Previous
              </Button>
              <span className="text-sm text-muted-foreground">
                Page {page} of {totalPages}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={page >= totalPages}
                onClick={() => goToPage(page + 1)}
              >
                Next
              </Button>
            </div>
          )}
        </>
      )}
    </main>
    </div>
  )
}

interface CatalogCardProps {
  entry: CatalogEntry
  adding: boolean
  onAdd: () => void
}

function CatalogCard({ entry, adding, onAdd }: CatalogCardProps) {
  const [coverError, setCoverError] = useState(false)

  useEffect(() => {
    setCoverError(false)
  }, [entry.coverUrl])

  return (
    <Card>
      <CardContent className="p-4 flex flex-col gap-3">
        <div className="relative aspect-[3/4] bg-muted rounded-sm flex items-center justify-center overflow-hidden ring-1 ring-black/5 dark:ring-white/10">
          {entry.coverUrl && !coverError ? (
            <img
              src={entry.coverUrl}
              alt={entry.title}
              className="object-cover w-full h-full"
              onError={() => setCoverError(true)}
            />
          ) : (
            <TypographicCover title={entry.title} author={entry.author} />
          )}
        </div>
        <div className="space-y-1">
          <h3 className="font-semibold text-sm line-clamp-2">{entry.title}</h3>
          {entry.author && <p className="text-xs text-muted-foreground">{entry.author}</p>}
          <div className="flex gap-2 text-xs text-muted-foreground">
            {entry.totalPages && <span>{entry.totalPages} pages</span>}
            <span>{entry.userCount} user(s)</span>
          </div>
          {entry.isbn && <p className="text-xs text-muted-foreground">ISBN: {entry.isbn}</p>}
        </div>
        <Button size="sm" onClick={onAdd} disabled={adding}>
          {adding ? 'Adding...' : 'Add to My Shelf'}
        </Button>
      </CardContent>
    </Card>
  )
}
