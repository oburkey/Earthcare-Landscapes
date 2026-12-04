'use client'

import { useEffect, useId } from 'react'
import { setUnsavedWork } from '@/lib/staleDeploy'

// While `active` is true:
// - closing / reloading the tab shows the browser's "Leave site?" prompt
// - clicking an in-app link (e.g. the nav) asks to confirm first
// - a stale deployment never auto-reloads the page (lib/staleDeploy.ts)
//
// Not covered: the browser's own Back button / swipe-back, which Next.js
// gives no way to intercept. Pages using this should keep a local draft too.
export function useUnsavedChangesGuard(active: boolean, message: string): void {
  const key = useId()

  useEffect(() => {
    if (!active) return
    setUnsavedWork(key, true)

    function onBeforeUnload(e: BeforeUnloadEvent) {
      e.preventDefault()
      e.returnValue = ''
    }

    // Capture phase on document runs before Next.js <Link>'s own click
    // handler, which skips navigation when the event is defaultPrevented.
    function onClick(e: MouseEvent) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const anchor = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) return
      const url = new URL(anchor.href, window.location.href)
      if (url.origin !== window.location.origin) return
      if (url.pathname === window.location.pathname && url.search === window.location.search) return
      if (!window.confirm(message)) {
        e.preventDefault()
        e.stopPropagation()
      }
    }

    window.addEventListener('beforeunload', onBeforeUnload)
    document.addEventListener('click', onClick, true)
    return () => {
      setUnsavedWork(key, false)
      window.removeEventListener('beforeunload', onBeforeUnload)
      document.removeEventListener('click', onClick, true)
    }
  }, [active, key, message])
}
