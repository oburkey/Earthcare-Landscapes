'use client'

import { useEffect, useState } from 'react'
import { onAppUpdated, reloadOnceIfStaleDeploy } from '@/lib/staleDeploy'

// Catches stale-deployment errors that never reach an error boundary — e.g.
// a server action awaited in a .then() or a setTimeout auto-save — and
// reloads the page once. Errors that do reach a boundary are handled in
// app/error.tsx and app/global-error.tsx.
//
// If the page has unsaved work, it is never reloaded automatically: this
// shows a banner asking the user to save or copy their work, then reload.
export default function StaleDeployReload() {
  const [appUpdated, setAppUpdated] = useState(false)

  useEffect(() => {
    function onRejection(e: PromiseRejectionEvent) { reloadOnceIfStaleDeploy(e.reason) }
    function onError(e: ErrorEvent) { reloadOnceIfStaleDeploy(e.error ?? e.message) }
    window.addEventListener('unhandledrejection', onRejection)
    window.addEventListener('error', onError)
    const unsubscribe = onAppUpdated(() => setAppUpdated(true))
    return () => {
      window.removeEventListener('unhandledrejection', onRejection)
      window.removeEventListener('error', onError)
      unsubscribe()
    }
  }, [])

  if (!appUpdated) return null

  return (
    <div
      role="alert"
      className="fixed inset-x-0 top-0 z-[100] flex flex-wrap items-center justify-center gap-3 border-b border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-900 shadow-sm dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200"
    >
      <span className="font-medium">App updated — save or copy your work, then reload.</span>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="rounded-md bg-amber-600 px-3 py-1 text-sm font-medium text-white hover:bg-amber-700 transition-colors"
      >
        Reload
      </button>
      <button
        type="button"
        onClick={() => setAppUpdated(false)}
        className="text-sm text-amber-800 underline-offset-2 hover:underline dark:text-amber-300"
      >
        Dismiss
      </button>
    </div>
  )
}
