'use client'

// App-wide upload indicator + the thing that starts the background photo
// queue (lib/photoQueue/queue.ts). Mounted once in the (app) layout so
// uploads keep going while the user moves between lots.

import { useEffect, useRef, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { discardItem, onPhotoUploaded, retryItem, startPhotoQueue } from '@/lib/photoQueue/queue'
import { usePhotoQueue } from '@/lib/photoQueue/usePhotoQueue'

const KIND_LABEL = { lot: 'Lot', extra_job: 'Extra job', incident: 'Incident' } as const

export default function PhotoQueueIndicator({ userId }: { userId: string }) {
  const router = useRouter()
  const pathname = usePathname()
  const q = usePhotoQueue()
  // Details list — closed by default.
  const [open, setOpen] = useState(false)
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pathRef = useRef(pathname)
  useEffect(() => { pathRef.current = pathname }, [pathname])

  useEffect(() => { startPhotoQueue(userId) }, [userId])

  // When a photo for the page being viewed finishes, refresh (debounced) so
  // the saved photo replaces its "uploading" placeholder.
  useEffect(() => onPhotoUploaded((e) => {
    if (e.target.kind === 'incident') return // IncidentsTab updates itself
    if (!pathRef.current.includes(e.target.id)) return
    if (refreshTimer.current) clearTimeout(refreshTimer.current)
    refreshTimer.current = setTimeout(() => router.refresh(), 1200)
  }), [router])

  const mine = q.items.filter((i) => i.ownerId === q.userId)
  const otherUser = q.items.length - mine.length
  const blocked = mine.filter((i) => i.blocked)
  const waiting = mine.filter((i) => !i.blocked && !q.activeIds.includes(i.id) && i.lastError)

  if (q.items.length === 0) return null

  const total = Math.max(q.batchTotal, q.batchDone + mine.length)
  const current = Math.min(q.batchDone + 1, total)

  let label: string
  let tone: string
  if (!q.online) {
    label = `No signal — ${mine.length} photo${mine.length !== 1 ? 's' : ''} saved on this device`
    tone = 'bg-amber-600'
  } else if (blocked.length > 0 && blocked.length === mine.length) {
    label = `${blocked.length} photo${blocked.length !== 1 ? 's' : ''} need${blocked.length === 1 ? 's' : ''} attention`
    tone = 'bg-red-600'
  } else if (mine.length > 0) {
    label = `Uploading ${current} of ${total}`
    tone = blocked.length > 0 || waiting.length > 0 ? 'bg-amber-600' : 'bg-green-700'
  } else {
    label = `${otherUser} photo${otherUser !== 1 ? 's' : ''} waiting for another user to sign in`
    tone = 'bg-gray-600'
  }

  return (
    <div
      className="fixed right-4 z-50 flex flex-col items-end gap-2 print:hidden"
      style={{ bottom: 'calc(env(safe-area-inset-bottom, 0px) + 1rem)' }}
    >
      {open && (
        <div className="w-80 max-h-[60vh] overflow-y-auto rounded-xl border border-border bg-surface shadow-lg p-3 text-sm space-y-2">
          <p className="text-xs text-fg-muted">
            Photos are saved on this device until they&apos;re uploaded. You can keep working or move to other lots.
          </p>
          {mine.map((i) => {
            const active = q.activeIds.includes(i.id)
            return (
              <div key={i.id} className="flex items-start justify-between gap-2 border-t border-border-subtle pt-2">
                <div className="min-w-0">
                  <p className="truncate text-fg-secondary" title={i.filename}>{i.filename}</p>
                  <p className="text-xs text-fg-muted">
                    {KIND_LABEL[i.target.kind]}
                    {' · '}
                    {active ? 'Uploading…' : i.blocked ? <span className="text-red-600">{i.lastError}</span> : i.lastError ? `Retrying soon — ${i.lastError}` : 'Waiting'}
                  </p>
                </div>
                {i.blocked && (
                  <div className="flex shrink-0 gap-2 text-xs">
                    <button type="button" onClick={() => retryItem(i.id)} className="text-accent-fg hover:underline">Retry</button>
                    <button
                      type="button"
                      onClick={() => {
                        if (window.confirm(`"${i.filename}" has NOT been uploaded. Delete it from this device?`)) discardItem(i.id)
                      }}
                      className="text-red-600 hover:underline"
                    >
                      Discard
                    </button>
                  </div>
                )}
              </div>
            )
          })}
          {otherUser > 0 && (
            <p className="border-t border-border-subtle pt-2 text-xs text-fg-muted">
              {otherUser} photo{otherUser !== 1 ? 's' : ''} added by another user on this device will upload when they sign in.
            </p>
          )}
        </div>
      )}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={`flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-white shadow-lg ${tone}`}
        aria-expanded={open}
      >
        {mine.length > 0 && q.online && blocked.length < mine.length && (
          <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden />
        )}
        {label}
      </button>
    </div>
  )
}
