'use client'

import { runSafely } from '@/lib/safeAction'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { toggleLotFlag } from './actions'
import { useSyncedState } from '@/lib/useSyncedState'
import { UNAPPROVE_FIRST } from '@/lib/lotReview'

type Flag = 'build_complete' | 'invoiced' | 'has_client_extras' | 'pending_review' | 'approved_for_invoicing'

interface Props {
  lotId: string
  siteId: string
  stageId: string
  buildComplete: boolean
  invoiced: boolean
  hasClientExtras: boolean
  siteHasClientExtras: boolean
  pendingReview: boolean
  approvedForInvoicing: boolean
  canSupervise: boolean
  isAdmin: boolean
}

export default function LotStatusToggles({
  lotId, siteId, stageId,
  buildComplete: initBuild,
  invoiced: initInvoiced,
  hasClientExtras: initClientExtras,
  siteHasClientExtras,
  pendingReview: initPendingReview,
  approvedForInvoicing: initApprovedForInvoicing,
  canSupervise,
  isAdmin,
}: Props) {
  const router = useRouter()
  // Follow the server values, e.g. a Final quant save flagging the lot
  const [buildComplete,        setBuildComplete]        = useSyncedState(initBuild)
  const [invoiced,             setInvoiced]             = useSyncedState(initInvoiced)
  const [hasClientExtras,      setHasClientExtras]      = useSyncedState(initClientExtras)
  const [pendingReview,        setPendingReview]        = useSyncedState(initPendingReview)
  const [approvedForInvoicing, setApprovedForInvoicing] = useSyncedState(initApprovedForInvoicing)
  const [error, setError]             = useState<string | null>(null)
  const [isPending, startTransition]  = useTransition()

  function toggle(flag: Flag, current: boolean, set: (v: boolean) => void, refresh = false) {
    const next = !current
    if (flag === 'pending_review' && next && approvedForInvoicing) {
      setError(UNAPPROVE_FIRST)
      return
    }
    const prevPendingReview = pendingReview
    set(next)
    setError(null)
    if (flag === 'approved_for_invoicing' && next) setPendingReview(false)
    startTransition(() => runSafely(async () => {
      const fd = new FormData()
      fd.set('lot_id',   lotId)
      fd.set('site_id',  siteId)
      fd.set('stage_id', stageId)
      fd.set('flag',     flag)
      fd.set('value',    String(next))
      const result = await toggleLotFlag(null, fd)
      if (result?.error) {
        set(current)
        // A failed approval didn't clear Pending review — show it again
        if (flag === 'approved_for_invoicing' && next) setPendingReview(prevPendingReview)
        setError(result.error)
      } else if (refresh) {
        router.refresh()
      }
    }, (message) => {
      // The call itself failed (no signal etc.) — put the toggle back.
      set(current)
      if (flag === 'approved_for_invoicing' && next) setPendingReview(prevPendingReview)
      setError(message)
    }))
  }

  const pill = (on: boolean) =>
    on
      ? 'bg-accent-dim text-accent-fg'
      : 'bg-surface-raised text-fg-muted hover:bg-surface-raised'

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap gap-2">
        {canSupervise && (
          <button
            type="button"
            disabled={isPending}
            onClick={() => toggle('build_complete', buildComplete, setBuildComplete)}
            className={`rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-60 ${pill(buildComplete)}`}
          >
            Build Complete
          </button>
        )}
        {isAdmin && (
          <>
            <button
              type="button"
              disabled={isPending}
              onClick={() => toggle('invoiced', invoiced, setInvoiced)}
              className={`rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-60 ${pill(invoiced)}`}
            >
              Invoiced
            </button>
            <button
              type="button"
              disabled={isPending}
              onClick={() => toggle('has_client_extras', hasClientExtras, setHasClientExtras, true)}
              className={`rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-60 ${pill(hasClientExtras && siteHasClientExtras)}`}
              title={!siteHasClientExtras ? 'Disabled at site level' : undefined}
            >
              Client Extras
            </button>
            <button
              type="button"
              disabled={isPending}
              onClick={() => toggle('pending_review', pendingReview, setPendingReview)}
              title={approvedForInvoicing && !pendingReview ? 'Un-approve first' : undefined}
              className={`rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-60 ${
                approvedForInvoicing && !pendingReview ? 'opacity-50 ' : ''
              }${
                pendingReview ? 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400' : 'bg-surface-raised text-fg-muted hover:bg-surface-raised'
              }`}
            >
              Pending Review
            </button>
            <button
              type="button"
              disabled={isPending}
              onClick={() => toggle('approved_for_invoicing', approvedForInvoicing, setApprovedForInvoicing)}
              className={`rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-60 ${pill(approvedForInvoicing)}`}
            >
              Approved for Invoicing
            </button>
          </>
        )}
      </div>
      {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
    </div>
  )
}
