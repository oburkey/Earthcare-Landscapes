'use client'

// The "Something went wrong" screen shown by app/error.tsx and
// app/global-error.tsx.
//
// - Logs the real error (message + digest) to the browser console and to the
//   server logs via /api/client-error, so the next report can be traced.
//   For errors thrown while rendering on the server, the browser only gets
//   the digest — search the Vercel logs for it to find the full error.
// - Admins also get the error details on screen (collapsed by default).
// - A tab left open across a deployment reloads itself once (lib/staleDeploy).

import { useEffect, useState } from 'react'
import { reloadOnceIfStaleDeploy } from '@/lib/staleDeploy'

type Props = {
  error: Error & { digest?: string }
  reset: () => void
  boundary: 'page' | 'global'
}

export default function ErrorScreen({ error, reset, boundary }: Props) {
  const [showDetails, setShowDetails] = useState(false)
  const [when] = useState(() => new Date())

  useEffect(() => {
    console.error(`[error screen] ${error?.name ?? 'Error'}: ${error?.message ?? '(no message)'}${error?.digest ? ` (digest ${error.digest})` : ''}`, error)

    if (reloadOnceIfStaleDeploy(error)) return

    let cancelled = false
    fetch('/api/client-error', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        boundary,
        name: error?.name,
        message: error?.message,
        digest: error?.digest,
        stack: error?.stack,
        url: window.location.href,
      }),
      keepalive: true,
      redirect: 'manual',
      cache: 'no-store',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { showDetails?: boolean } | null) => { if (!cancelled && data?.showDetails) setShowDetails(true) })
      .catch(() => { /* offline — the console log above still has it */ })
    return () => { cancelled = true }
  }, [error, boundary])

  return (
    <div className="min-h-screen bg-stone-50 flex items-center justify-center px-4">
      <div className="max-w-sm w-full text-center space-y-4">
        <div className="space-y-1.5">
          <h2 className="text-base font-semibold text-stone-800">Something went wrong</h2>
          <p className="text-sm text-stone-500">An unexpected error occurred. Please try again.</p>
        </div>
        <div className="flex justify-center gap-2">
          <button
            onClick={reset}
            className="inline-flex items-center px-4 py-2 rounded-lg bg-green-700 text-white text-sm font-medium hover:bg-green-800 transition-colors"
          >
            Try again
          </button>
          <button
            onClick={() => window.location.reload()}
            className="inline-flex items-center px-4 py-2 rounded-lg border border-stone-300 bg-white text-stone-700 text-sm font-medium hover:bg-stone-100 transition-colors"
          >
            Reload page
          </button>
        </div>

        {showDetails && (
          // Collapsed by default — admin-only diagnostics.
          <details className="text-left rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs text-stone-600">
            <summary className="cursor-pointer select-none font-medium text-stone-700">Error details (admin)</summary>
            <dl className="mt-2 space-y-1.5 break-words">
              <div><dt className="inline font-semibold">Error: </dt><dd className="inline">{error?.name ?? 'Error'}: {error?.message || '(no message)'}</dd></div>
              {error?.digest && <div><dt className="inline font-semibold">Digest: </dt><dd className="inline font-mono">{error.digest}</dd></div>}
              <div><dt className="inline font-semibold">Page: </dt><dd className="inline">{typeof window !== 'undefined' ? window.location.pathname : ''}</dd></div>
              <div><dt className="inline font-semibold">Time: </dt><dd className="inline">{when.toLocaleString('en-AU', { timeZone: 'Australia/Perth' })}</dd></div>
              {error?.digest && (
                <p className="text-stone-500">A digest means the error happened on the server — search the Vercel logs for it to see the full error.</p>
              )}
            </dl>
            {error?.stack && (
              <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-stone-100 p-2 font-mono text-[10px] leading-snug">{error.stack}</pre>
            )}
          </details>
        )}
      </div>
    </div>
  )
}
