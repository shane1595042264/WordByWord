import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { ProcessingLogDialog } from '../processing-log-dialog'

// The log pane polls /processing/:jobId/logs every 2s while a job is live. A 429
// there is self-inflicted (the app's own polling) and transient, so it must not
// tear the interval down for the rest of the job (KAN-293).
function mockFetch(sequence: Array<{ status: number; logs?: unknown[]; throws?: boolean }>) {
  let i = 0
  const logCalls: number[] = []
  const logUrls: string[] = []
  const fetchMock = vi.fn(async (url: string) => {
    if (typeof url === 'string' && url.includes('/api/auth/token')) {
      return { ok: true, status: 200, json: async () => ({ token: 'tok' }) }
    }
    const step = sequence[Math.min(i, sequence.length - 1)]
    i++
    logCalls.push(step.status)
    logUrls.push(url)
    if (step.throws) throw new TypeError('Failed to fetch')
    return {
      ok: step.status >= 200 && step.status < 300,
      status: step.status,
      json: async () => ({ logs: step.logs ?? [] }),
    }
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return { logCalls, logUrls }
}

const entry = (message: string, timestamp = new Date().toISOString()) => ({
  timestamp,
  level: 'info',
  stage: 'extract',
  message,
})

/** Advance the poll interval and drain the fetch promise chain deterministically. */
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    for (let i = 0; i < 10; i++) await Promise.resolve()
  })
}

describe('ProcessingLogDialog transient 429 handling', () => {
  const realFetch = globalThis.fetch

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    globalThis.fetch = realFetch
    vi.restoreAllMocks()
  })

  it('keeps polling through a 429 and recovers on the next tick', async () => {
    const { logCalls } = mockFetch([
      { status: 429 },
      { status: 429 },
      { status: 200, logs: [entry('extracted page 1')] },
    ])

    render(
      <ProcessingLogDialog jobId="job-1" bookTitle="Test Book" open onClose={() => {}} isLive />
    )

    // Initial fetch 429s — the pane must not show the terminal failure text.
    await advance(0)
    expect(logCalls).toEqual([429])
    expect(screen.queryByTestId('processing-log-error')).toBeNull()

    // The interval is still alive, so the next tick fires (the old code had
    // cleared it here and this would stay at one call).
    await advance(2000)
    expect(logCalls).toEqual([429, 429])
    expect(screen.queryByTestId('processing-log-error')).toBeNull()

    // Once the window drains, logs stream again.
    await advance(2000)
    expect(logCalls).toEqual([429, 429, 200])
    expect(screen.getByText(/extracted page 1/)).toBeTruthy()
    expect(screen.queryByTestId('processing-log-error')).toBeNull()
  })

  it('still stops polling permanently on a non-429 failure', async () => {
    const { logCalls } = mockFetch([{ status: 500 }])

    render(
      <ProcessingLogDialog jobId="job-2" bookTitle="Test Book" open onClose={() => {}} isLive />
    )

    await advance(0)
    expect(screen.getByTestId('processing-log-error').textContent).toMatch(/Failed to load logs/i)

    // Interval was torn down: no further requests.
    await advance(2000)
    await advance(2000)
    expect(logCalls).toEqual([500])
  })
})

// Any other failure (a 502 while Railway rolls a deploy, a network blip) still
// stops the poll, but keeps the lines already shown and offers a Retry that
// resumes from the ?since= cursor (KAN-448).
describe('ProcessingLogDialog failed fetch + Retry', () => {
  const realFetch = globalThis.fetch

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    globalThis.fetch = realFetch
    vi.restoreAllMocks()
  })

  for (const failure of [
    { name: 'a 502', step: { status: 502 } },
    { name: 'a rejected fetch', step: { status: 0, throws: true } },
  ]) {
    it(`keeps loaded lines after ${failure.name} and Retry resumes from the cursor`, async () => {
      const ts = '2026-12-13T10:00:00.000Z'
      const { logCalls, logUrls } = mockFetch([
        { status: 200, logs: [entry('extracted page 1', ts)] },
        failure.step,
        { status: 200, logs: [entry('extracted page 2', '2026-12-13T10:00:05.000Z')] },
        { status: 200, logs: [] },
      ])

      render(
        <ProcessingLogDialog jobId="job-3" bookTitle="Test Book" open onClose={() => {}} isLive />
      )

      await advance(0)
      expect(screen.getByText(/extracted page 1/)).toBeTruthy()

      await advance(2000)
      expect(logCalls).toHaveLength(2)
      expect(screen.getByTestId('processing-log-error').textContent).toMatch(/Failed to load logs/i)
      // The line already received is still on screen.
      expect(screen.getByText(/extracted page 1/)).toBeTruthy()

      // Poll is stopped until the user retries.
      await advance(4000)
      expect(logCalls).toHaveLength(2)

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await advance(0)
      expect(logCalls).toHaveLength(3)
      expect(logUrls[2]).toContain(`since=${encodeURIComponent('2026-12-13T10:00:00.001Z')}`)
      expect(screen.getByText(/extracted page 1/)).toBeTruthy()
      expect(screen.getByText(/extracted page 2/)).toBeTruthy()
      expect(screen.queryByTestId('processing-log-error')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()

      // Live polling resumed.
      await advance(2000)
      expect(logCalls).toHaveLength(4)
    })
  }

  it('Retry on a finished job fetches once and does not start polling', async () => {
    const { logCalls } = mockFetch([
      { status: 502 },
      { status: 200, logs: [entry('job complete')] },
    ])

    render(
      <ProcessingLogDialog jobId="job-4" bookTitle="Test Book" open onClose={() => {}} isLive={false} />
    )

    await advance(0)
    expect(screen.getByTestId('processing-log-error')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await advance(0)
    expect(screen.getByText(/job complete/)).toBeTruthy()

    await advance(4000)
    expect(logCalls).toEqual([502, 200])
  })

  it('a 401 stays terminal with the session-expired copy and no Retry', async () => {
    const { logCalls } = mockFetch([
      { status: 200, logs: [entry('extracted page 1')] },
      { status: 401 },
    ])

    render(
      <ProcessingLogDialog jobId="job-5" bookTitle="Test Book" open onClose={() => {}} isLive />
    )

    await advance(0)
    await advance(2000)
    expect(screen.getByTestId('processing-log-error').textContent).toMatch(/Session expired/i)
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()

    await advance(4000)
    expect(logCalls).toEqual([200, 401])
  })
})
