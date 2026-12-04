'use client'

// Photos for one lot / extra job still in the background upload queue,
// shown as "uploading" thumbnails until the saved photo replaces them.

import { useEffect, useMemo, useState } from 'react'
import { pendingForTarget } from '@/lib/photoQueue/queue'
import { usePhotoQueue } from '@/lib/photoQueue/usePhotoQueue'
import type { PhotoTarget } from '@/lib/photoQueue/types'

export default function PendingPhotos({ target }: { target: PhotoTarget }) {
  const q = usePhotoQueue()
  const items = useMemo(() => pendingForTarget(q, target), [q, target])

  // Object URLs for thumbnails, keyed by item id; revoked when items leave.
  const [urls, setUrls] = useState<Record<string, string>>({})
  const idsKey = items.map((i) => i.id).join(',')
  useEffect(() => {
    const next: Record<string, string> = {}
    for (const i of items) next[i.id] = URL.createObjectURL(i.blob)
    setUrls(next)
    return () => { for (const u of Object.values(next)) URL.revokeObjectURL(u) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the set of items changes
  }, [idsKey])

  if (items.length === 0) return null

  return (
    <div className="mb-4">
      <p className="text-sm font-semibold text-fg-secondary mb-2">
        Uploading <span className="ml-1 font-normal text-fg-muted">({items.length})</span>
      </p>
      <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
        {items.map((i) => {
          const active = q.activeIds.includes(i.id)
          const status = active ? 'Uploading…' : i.blocked ? 'Needs attention' : !q.online ? 'No signal' : i.lastError ? 'Retrying…' : 'Waiting…'
          return (
            <div key={i.id} className="relative aspect-square rounded-lg overflow-hidden bg-surface-raised" title={i.lastError ?? i.filename}>
              {urls[i.id] && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={urls[i.id]} alt="" className="w-full h-full object-cover opacity-60" />
              )}
              <span className={`absolute inset-x-0 bottom-0 px-1.5 py-1 text-center text-[11px] font-medium text-white ${i.blocked ? 'bg-red-600/90' : 'bg-black/60'}`}>
                {status}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
