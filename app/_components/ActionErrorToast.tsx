'use client'

// App-wide "couldn't save" message for server action calls that failed in a
// transition with no error display of their own (lib/safeAction.ts).

import { useEffect, useRef, useState } from 'react'
import { onActionFailed } from '@/lib/safeAction'

export default function ActionErrorToast() {
  const [message, setMessage] = useState<string | null>(null)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const unsubscribe = onActionFailed((m) => {
      setMessage(m)
      if (hideTimer.current) clearTimeout(hideTimer.current)
      hideTimer.current = setTimeout(() => setMessage(null), 8000)
    })
    return () => {
      unsubscribe()
      if (hideTimer.current) clearTimeout(hideTimer.current)
    }
  }, [])

  if (!message) return null

  return (
    <div
      role="alert"
      className="fixed inset-x-3 z-[100] mx-auto flex max-w-md items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 shadow-lg dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200 print:hidden"
      style={{ bottom: 'calc(env(safe-area-inset-bottom, 0px) + 5rem)' }}
    >
      <span className="flex-1">{message}</span>
      <button
        type="button"
        onClick={() => setMessage(null)}
        aria-label="Dismiss"
        className="shrink-0 text-amber-800 hover:text-amber-950 dark:text-amber-300"
      >
        ✕
      </button>
    </div>
  )
}
