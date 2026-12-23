'use client'

import { Fragment, useState, useMemo, useEffect, useRef, useTransition } from 'react'
import { saveLotQuote } from './quote-actions'
import type { QuoteItemPayload, QuoteType, SaveQuotePayload } from './quote-actions'
import { announceAppUpdated, isStaleDeployError } from '@/lib/staleDeploy'
import { formatSavedTime } from '@/app/(app)/quotes/quoteDraft'
import {
  fingerprintQuant, readQuantDraft, writeQuantDraft, clearQuantDraft,
  type QuantDraft, type QuantFormState,
} from './lotQuantDraft'

// Result of one save attempt. Never throws — a failed call (no signal, iOS
// still waking up after the app was in the background, signed out, newer
// deployment) comes back as { ok: false } so it can't reach the error screen.
type SaveOutcome =
  | { ok: true; note?: string }
  | { ok: false; message: string; retry: boolean }

async function trySave(payload: SaveQuotePayload): Promise<SaveOutcome> {
  try {
    const result = await saveLotQuote(payload)
    if (result && 'error' in result) return { ok: false, message: result.error, retry: false }
    return { ok: true, note: result && 'note' in result ? result.note : undefined }
  } catch (e) {
    if (isStaleDeployError(e)) {
      announceAppUpdated()
      return { ok: false, message: 'The app was updated — reload to keep saving. Your numbers are kept on this device.', retry: false }
    }
    const digest = (e as { digest?: unknown } | null)?.digest
    if (typeof digest === 'string' && digest.startsWith('NEXT_REDIRECT')) {
      return { ok: false, message: 'You were signed out — sign in again to save. Your numbers are kept on this device.', retry: false }
    }
    console.warn('[quant sheet] save failed — will retry', e)
    return { ok: false, message: "Couldn't reach the server — your numbers are kept on this device and will save automatically.", retry: true }
  }
}

// Auto-save retry delays after a failed save: 5s, 10s, 20s, 40s, then every 60s.
function retryDelayMs(attempt: number): number {
  return Math.min(60_000, 5000 * 2 ** Math.min(attempt, 4))
}

// ── Types ─────────────────────────────────────────────────────────────────────

type TemplateItem = {
  id: string
  name: string
  unit: string
  unit_price: number | null
  is_auto_calculated: boolean
  auto_calc_formula: string | null
  plant_category: 'front' | 'rear' | null
  order_index: number
  isClientExtra?: boolean
  // Controlled by the "Include rear & side irrigation" tick box.
  is_rear_side_irrigation?: boolean
}

type TemplateSection = {
  id: string
  name: string
  order_index: number
  items: TemplateItem[]
  isClientExtra?: boolean
}

type QuoteData = {
  id: string
  status: 'draft' | 'submitted' | 'approved'
  notes: string | null
  lastEditedByName: string | null
  lastEditedAt: string | null
  // "Include rear & side irrigation" tick box; missing = ticked.
  includeRearSideIrrigation?: boolean
  items: { template_item_id: string; quantity: number | null; unit_price_snapshot: number | null }[]
} | null

type PlantRatios = {
  frontRatio: number
  rearRatio: number
  frontPotSplit: Record<string, number>
  rearPotSplit: Record<string, number>
}

type Props = {
  lotId: string
  siteId: string
  stageId: string
  isAdmin: boolean
  canManage: boolean
  canSupervise?: boolean
  sections: TemplateSection[]
  estimatedQuote: QuoteData
  finalQuote: QuoteData
  showClientExtras?: boolean
  contractPrice?: number | null
  plantRatios?: PlantRatios
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildVariantGroups(allItems: TemplateItem[]): {
  variantGroups: Map<string, TemplateItem[]>
  secondaryIds: Set<string>
} {
  const variantGroups = new Map<string, TemplateItem[]>()
  for (const item of allItems) {
    const m = item.auto_calc_formula?.match(/^variant_group:(.+)$/)
    if (m) {
      const group = m[1]
      if (!variantGroups.has(group)) variantGroups.set(group, [])
      variantGroups.get(group)!.push(item)
    }
  }
  const secondaryIds = new Set<string>()
  variantGroups.forEach((items) => {
    for (let i = 1; i < items.length; i++) secondaryIds.add(items[i].id)
  })
  return { variantGroups, secondaryIds }
}

function initValues(quote: QuoteData): Record<string, string> {
  if (!quote) return {}
  return Object.fromEntries(
    quote.items
      .filter((i) => i.quantity !== null)
      .map((i) => [i.template_item_id, String(i.quantity)])
  )
}

function initVariantSel(
  quote: QuoteData,
  variantGroups: Map<string, TemplateItem[]>
): Record<string, string> {
  const sel: Record<string, string> = {}
  variantGroups.forEach((items, groupName) => {
    if (items.length > 0) sel[groupName] = items[0].id
  })
  if (quote) {
    variantGroups.forEach((items, groupName) => {
      for (const item of items) {
        const saved = quote.items.find(
          (i) => i.template_item_id === item.id && i.quantity !== null
        )
        if (saved) { sel[groupName] = item.id; break }
      }
    })
  }
  return sel
}

// Formats an ISO timestamp as "5 Aug 2026 at 2:30 pm", anchored to
// Australia/Perth regardless of the viewer's local timezone — same
// Intl.DateTimeFormat + explicit timeZone approach used by the Perth
// "today" helpers in ScheduleView.tsx / FortnightCalendar.tsx /
// PreStartsTab.tsx, so this renders identically during SSR and client
// hydration (no mismatch).
function formatPerthDateTime(iso: string): string {
  const date = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Perth', day: 'numeric', month: 'short', year: 'numeric',
  }).format(new Date(iso))
  const time = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Perth', hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(new Date(iso)).toLowerCase()
  return `${date} at ${time}`
}

function commonPrefix(strings: string[]): string {
  if (strings.length === 0) return ''
  let prefix = strings[0]
  for (let i = 1; i < strings.length; i++) {
    while (!strings[i].startsWith(prefix)) prefix = prefix.slice(0, -1)
  }
  return prefix.trimEnd()
}

// Bed m² items used to derive garden bed area for plant auto-calc
const FRONT_BED_NAMES = ['Mulch Limestone 32mm', 'Black Mulch', 'White Mulch']
const FRONT_SECTION = 'Softscape Works — Front'
const REAR_BED_NAMES = ['Limestone Mulch', 'Black Mulch']
const REAR_SECTION = 'Rear & Side Lot'

// Toggle items that should default to YES on a fresh (unsaved) lot
// (Irrigation items moved to ITEM type — always included, no longer toggles)
const DEFAULT_YES_TOGGLES = new Set<string>([])

// ── Component ─────────────────────────────────────────────────────────────────

export default function LotQuantities({
  lotId, siteId, stageId,
  isAdmin, canManage, canSupervise,
  sections, estimatedQuote, finalQuote,
  showClientExtras = true,
  plantRatios,
}: Props) {
  const [open, setOpen] = useState(false)
  const hasFinalData    = !!finalQuote     && finalQuote.items.some((i) => i.quantity !== null)
  const hasEstimateData = !!estimatedQuote && estimatedQuote.items.some((i) => i.quantity !== null)
  // Estimate isn't an option for non-admins at all — default to Final when it
  // has data, otherwise Estimate for admins and Final for everyone else.
  const [quoteType, setQuoteType] = useState<QuoteType>(
    hasFinalData ? 'final' : (isAdmin ? 'estimate' : 'final')
  )
  function quoteForType(type: QuoteType): QuoteData {
    return type === 'estimate' ? estimatedQuote : finalQuote
  }
  // Rear & side irrigation tick box for a tab. A Final that hasn't been
  // created yet starts with the Estimate's setting (the server applies the
  // same rule when it creates the Final).
  function rearIrrSettingFor(type: QuoteType): boolean {
    const quote = quoteForType(type)
    if (quote) return quote.includeRearSideIrrigation !== false
    if (type === 'final' && estimatedQuote) return estimatedQuote.includeRearSideIrrigation !== false
    return true
  }
  const activeQuote = quoteForType(quoteType)
  // The quote matching the initial active mode above — used to seed initial
  // state below (must match the useState initializer, or the default mode
  // would open showing the wrong quote's data).
  const initialQuote = quoteForType(hasFinalData ? 'final' : (isAdmin ? 'estimate' : 'final'))

  const allItems = useMemo(
    () => sections.flatMap((s) => s.items.map((item) => ({ ...item, isClientExtra: s.isClientExtra ?? false }))),
    [sections]
  )
  const { variantGroups, secondaryIds } = useMemo(
    () => buildVariantGroups(allItems),
    [allItems]
  )

  const [values, setValues] = useState<Record<string, string>>(() => {
    const base = initValues(initialQuote)
    // Seed the four irrigation toggles to YES when there is no saved value for them
    for (const item of allItems) {
      if (item.unit === 'toggle' && DEFAULT_YES_TOGGLES.has(item.name) && !(item.id in base)) {
        base[item.id] = '1'
      }
    }
    return base
  })
  const [variantSel, setVariantSel] = useState<Record<string, string>>(
    () => initVariantSel(initialQuote, variantGroups)
  )
  const [notes, setNotes]           = useState(initialQuote?.notes ?? '')
  const [includeRearIrr, setIncludeRearIrr] = useState(() => rearIrrSettingFor(hasFinalData ? 'final' : (isAdmin ? 'estimate' : 'final')))
  // Shown on the Estimate when its tick box couldn't be applied to the Final.
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError]           = useState<string | null>(null)
  const [saved, setSaved]           = useState(false)
  const [isPending, startTransition] = useTransition()

  // Auto-save: 5s after the last change, silently save in the background.
  // dirtyRef tracks whether there's anything new to save since the last
  // successful save; latestRef mirrors the latest state so the deferred
  // save (fired from a setTimeout) never reads a stale closure.
  // 'retrying': the last save didn't reach the server; it retries by itself.
  const [autoSaveStatus, setAutoSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'retrying' | 'error'>('idle')
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const autoSaveHideRef  = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dirtyRef         = useRef(false)
  // Bumped on every edit, so a save only clears "dirty" if nothing changed
  // while it was in flight.
  const editSeqRef       = useRef(0)
  const savingRef        = useRef(false)
  const retryAttemptRef  = useRef(0)
  const latestRef        = useRef({ values, variantSel, notes, quoteType, includeRearIrr })

  useEffect(() => {
    latestRef.current = { values, variantSel, notes, quoteType, includeRearIrr }
  })

  useEffect(() => {
    return () => {
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
      if (autoSaveHideRef.current) clearTimeout(autoSaveHideRef.current)
    }
  }, [])

  // ── Local draft ───────────────────────────────────────────────────────────
  // A draft found on this device that differs from the server, waiting for
  // Restore / Discard. While it's waiting, edits aren't written over it.
  const [pendingDraft, setPendingDraft] = useState<QuantDraft | null>(null)

  function offerDraft(type: QuoteType, current: QuantFormState) {
    const draft = readQuantDraft(lotId, type)
    if (draft && fingerprintQuant(draft.form) !== fingerprintQuant(current)) setPendingDraft(draft)
    else {
      if (draft) clearQuantDraft(lotId, type)
      setPendingDraft(null)
    }
  }

  // On open: offer any draft left from a failed save or an app restart.
  // Runs after mount only (localStorage isn't available during SSR).
  useEffect(() => {
    if (!canManage) return
    offerDraft(quoteType, { values, variantSel, notes, includeRearSideIrrigation: includeRearIrr })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, against the initial server state
  }, [])

  // Keep the draft up to date on every edit.
  useEffect(() => {
    if (!dirtyRef.current || pendingDraft) return
    writeQuantDraft(lotId, quoteType, { values, variantSel, notes, includeRearSideIrrigation: includeRearIrr })
  }, [values, variantSel, notes, includeRearIrr, quoteType, lotId, pendingDraft])

  // Back from the background / signal back: save anything still unsaved,
  // after a short pause so iOS has the network up again.
  useEffect(() => {
    function resume() {
      if (document.visibilityState !== 'visible' || !dirtyRef.current) return
      retryAttemptRef.current = 0
      clearAutoSaveTimer()
      autoSaveTimerRef.current = setTimeout(() => { void performAutoSave() }, 1500)
    }
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
    window.addEventListener('pageshow', resume)
    return () => {
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', resume)
      window.removeEventListener('pageshow', resume)
    }
  })

  function restoreDraft() {
    if (!pendingDraft) return
    const { form } = pendingDraft
    setPendingDraft(null)
    setValues(form.values)
    setVariantSel(form.variantSel)
    setNotes(form.notes)
    setIncludeRearIrr(form.includeRearSideIrrigation !== false)
    setSaved(false)
    setError(null)
    scheduleAutoSave()
  }

  function discardDraft() {
    if (!pendingDraft) return
    if (!confirm(`Discard the unsaved quant sheet changes from ${formatSavedTime(new Date(pendingDraft.savedAt))}? This can't be undone.`)) return
    clearQuantDraft(lotId, quoteType)
    setPendingDraft(null)
  }

  const cornerFlagItem = useMemo(
    () => allItems.find((i) => i.auto_calc_formula === 'corner_lot_flag'),
    [allItems]
  )
  const isCornerLot = cornerFlagItem ? values[cornerFlagItem.id] === '1' : false

  // Plant auto-calc: map bed m² and plant item IDs
  const plantCalcIds = useMemo(() => {
    const frontBedIds: string[] = []
    const rearBedIds: string[] = []
    const frontPlantIds: Record<string, string> = {}
    const rearPlantIds: Record<string, string> = {}

    for (const section of sections) {
      for (const item of section.items) {
        if (section.name === FRONT_SECTION && FRONT_BED_NAMES.includes(item.name))
          frontBedIds.push(item.id)
        if (section.name === REAR_SECTION && REAR_BED_NAMES.includes(item.name))
          rearBedIds.push(item.id)
        if (item.plant_category === 'front' && item.name === '130/140mm plants')
          frontPlantIds['130mm'] = item.id
        if (item.plant_category === 'front' && item.name === '200mm plants')
          frontPlantIds['200mm'] = item.id
        if (item.plant_category === 'rear' && item.name === '130/140mm plants')
          rearPlantIds['130mm'] = item.id
        if (item.plant_category === 'rear' && item.name === '200mm plants')
          rearPlantIds['200mm'] = item.id
      }
    }
    return { frontBedIds, rearBedIds, frontPlantIds, rearPlantIds }
  }, [sections])

  function computePlantValues(vals: Record<string, string>): Record<string, string> {
    if (!plantRatios) return {}
    const { frontBedIds, rearBedIds, frontPlantIds, rearPlantIds } = plantCalcIds
    const frontM2 = frontBedIds.reduce((s, id) => s + (parseFloat(vals[id] || '0') || 0), 0)
    const rearM2 = rearBedIds.reduce((s, id) => s + (parseFloat(vals[id] || '0') || 0), 0)
    const fp = Math.ceil(frontM2 * plantRatios.frontRatio)
    const rp = Math.ceil(rearM2 * plantRatios.rearRatio)
    const updates: Record<string, string> = {}
    if (frontPlantIds['130mm']) updates[frontPlantIds['130mm']] = String(Math.ceil(fp * (plantRatios.frontPotSplit['130mm'] ?? 75) / 100))
    if (frontPlantIds['200mm']) updates[frontPlantIds['200mm']] = String(Math.ceil(fp * (plantRatios.frontPotSplit['200mm'] ?? 25) / 100))
    if (rearPlantIds['130mm']) updates[rearPlantIds['130mm']] = String(Math.ceil(rp * (plantRatios.rearPotSplit['130mm'] ?? 75) / 100))
    if (rearPlantIds['200mm']) updates[rearPlantIds['200mm']] = String(Math.ceil(rp * (plantRatios.rearPotSplit['200mm'] ?? 25) / 100))
    return updates
  }

  function recalculatePlants() {
    setSaved(false)
    scheduleAutoSave()
    setValues((prev) => ({ ...prev, ...computePlantValues(prev) }))
  }

  function switchMode(type: QuoteType) {
    if (dirtyRef.current && !confirm('This tab has changes that haven\'t saved yet. They\'re kept on this device and will be offered when you come back to this tab. Switch anyway?')) return
    const quote = quoteForType(type)
    clearAutoSaveTimer()
    dirtyRef.current = false
    retryAttemptRef.current = 0
    setAutoSaveStatus('idle')
    setQuoteType(type)
    const nextForm = {
      values: initValues(quote),
      variantSel: initVariantSel(quote, variantGroups),
      notes: quote?.notes ?? '',
      includeRearSideIrrigation: rearIrrSettingFor(type),
    }
    setValues(nextForm.values)
    setVariantSel(nextForm.variantSel)
    setNotes(nextForm.notes)
    setIncludeRearIrr(nextForm.includeRearSideIrrigation)
    setError(null)
    setNotice(null)
    setSaved(false)
    if (canManage) offerDraft(type, nextForm)
  }

  function toggle(itemId: string) {
    setSaved(false)
    scheduleAutoSave()
    setValues((prev) => ({ ...prev, [itemId]: prev[itemId] === '1' ? '0' : '1' }))
  }

  function setVal(itemId: string, value: string) {
    setSaved(false)
    scheduleAutoSave()
    setValues((prev) => {
      const next = { ...prev, [itemId]: value }

      if (quoteType === 'estimate' && plantRatios) {
        const { frontBedIds, rearBedIds, frontPlantIds, rearPlantIds } = plantCalcIds
        const isBedItem = frontBedIds.includes(itemId) || rearBedIds.includes(itemId)
        if (isBedItem) {
          const allPlantIds = [...Object.values(frontPlantIds), ...Object.values(rearPlantIds)]
          const allEmpty = allPlantIds.every((id) => !next[id] || next[id] === '' || next[id] === '0')
          if (allEmpty) {
            Object.assign(next, computePlantValues(next))
          }
        }
      }

      return next
    })
  }

  function toggleRearIrrigation() {
    setSaved(false)
    scheduleAutoSave()
    setIncludeRearIrr((v) => !v)
  }

  function selectVariant(groupName: string, itemId: string) {
    setSaved(false)
    scheduleAutoSave()
    setVariantSel((prev) => ({ ...prev, [groupName]: itemId }))
  }

  function getItemQty(
    item: TemplateItem,
    valsOverride?: Record<string, string>,
    variantOverride?: Record<string, string>
  ): number | null {
    const vals    = valsOverride ?? values
    const variant = variantOverride ?? variantSel
    if (item.unit === 'ITEM') return 1
    if (item.unit === 'toggle') return vals[item.id] === '1' ? 1 : 0
    const m = item.auto_calc_formula?.match(/^variant_group:(.+)$/)
    if (m) {
      if (variant[m[1]] !== item.id) return null
      const v = vals[item.id]
      return v !== undefined && v !== '' ? parseFloat(v) : null
    }
    const v = vals[item.id]
    return v !== undefined && v !== '' ? parseFloat(v) : null
  }

  // Quantity as it counts towards totals: rear & side irrigation counts as 0
  // while its tick box is unticked (the real quantity is still saved, held).
  function countedQty(item: TemplateItem): number | null {
    if (item.is_rear_side_irrigation && !includeRearIrr) return 0
    return getItemQty(item)
  }

  function buildItemsPayload(
    valsOverride?: Record<string, string>,
    variantOverride?: Record<string, string>
  ): QuoteItemPayload[] {
    return allItems.map((item) => {
      const qty = getItemQty(item, valsOverride, variantOverride)
      return {
        template_item_id:    item.id,
        item_name:           item.name,
        unit:                item.unit,
        quantity:            qty === null || isNaN(qty) ? null : qty,
        unit_price_snapshot: item.unit_price ?? null,
      }
    })
  }

  function clearAutoSaveTimer() {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = null
    }
  }

  // Never throws (it runs from timers and resume events, outside React).
  async function performAutoSave() {
    autoSaveTimerRef.current = null
    if (!dirtyRef.current || isApproved || !canEditActiveTab) return
    // Backgrounded: iOS may freeze the request half-way. Wait for the app to
    // come back — the resume handler saves then.
    if (document.visibilityState === 'hidden') return
    // A save is already running — try again once it's had time to finish.
    if (savingRef.current) {
      autoSaveTimerRef.current = setTimeout(() => { void performAutoSave() }, 2000)
      return
    }
    if (autoSaveHideRef.current) {
      clearTimeout(autoSaveHideRef.current)
      autoSaveHideRef.current = null
    }
    setAutoSaveStatus('saving')
    const { values: v, variantSel: vs, notes: n, quoteType: qt, includeRearIrr: rearIrr } = latestRef.current
    const seq = editSeqRef.current
    savingRef.current = true
    const outcome = await trySave({
      lotId, siteId, stageId,
      quoteType: qt,
      status: 'submitted',
      notes: n,
      items: buildItemsPayload(v, vs),
      includeRearSideIrrigation: rearIrr,
    })
    savingRef.current = false
    // Saved, with no edits since: the draft for that tab is no longer needed.
    if (outcome.ok && editSeqRef.current === seq) clearQuantDraft(lotId, qt)
    // The tab was switched while saving — that tab's state is gone, so
    // whatever happened is no longer this screen's to show.
    if (latestRef.current.quoteType !== qt) return
    if (outcome.ok) {
      retryAttemptRef.current = 0
      if (editSeqRef.current === seq) dirtyRef.current = false
      setError(null)
      if (outcome.note) setNotice(outcome.note)
      setAutoSaveStatus('saved')
      autoSaveHideRef.current = setTimeout(() => setAutoSaveStatus('idle'), 2000)
    } else if (outcome.retry) {
      setAutoSaveStatus('retrying')
      const delay = retryDelayMs(retryAttemptRef.current++)
      clearAutoSaveTimer()
      autoSaveTimerRef.current = setTimeout(() => { void performAutoSave() }, delay)
    } else {
      setAutoSaveStatus('error')
      setError(outcome.message)
    }
  }

  // Called on every quant sheet edit — (re)starts the 5s debounce timer.
  function scheduleAutoSave() {
    dirtyRef.current = true
    editSeqRef.current++
    if (isApproved || !canEditActiveTab) return
    clearAutoSaveTimer()
    autoSaveTimerRef.current = setTimeout(() => { void performAutoSave() }, 5000)
  }

  function handleSave() {
    // Manual save takes priority over any pending auto-save.
    clearAutoSaveTimer()
    if (autoSaveHideRef.current) {
      clearTimeout(autoSaveHideRef.current)
      autoSaveHideRef.current = null
    }
    setAutoSaveStatus('idle')
    setError(null)
    setSaved(false)

    const items = buildItemsPayload()
    const seq = editSeqRef.current
    const qt = quoteType

    // trySave never throws, so a failed save can't reach the error screen
    // (an error thrown inside a transition would).
    startTransition(async () => {
      savingRef.current = true
      const outcome = await trySave({
        lotId, siteId, stageId, quoteType: qt,
        status: 'submitted',
        notes,
        items,
        includeRearSideIrrigation: includeRearIrr,
      })
      savingRef.current = false
      if (outcome.ok) {
        retryAttemptRef.current = 0
        setSaved(true)
        if (outcome.note) setNotice(outcome.note)
        if (editSeqRef.current === seq) {
          dirtyRef.current = false
          clearQuantDraft(lotId, qt)
        }
      } else {
        setError(outcome.message)
        if (outcome.retry) {
          // Keep it dirty and let auto-save keep trying.
          dirtyRef.current = true
          setAutoSaveStatus('retrying')
          clearAutoSaveTimer()
          autoSaveTimerRef.current = setTimeout(() => { void performAutoSave() }, retryDelayMs(retryAttemptRef.current++))
        }
      }
    })
  }

  // Copies every quantity from the Estimate into the Final tab, then saves
  // through the normal saveLotQuote path — same pending_review /
  // stock-deduction-diffing / last-edited-by / admin-only-section-preservation
  // side effects as any other save, since it's just a payload built from
  // different source data.
  function copyFromEstimate() {
    if (quoteType !== 'final') return
    const sourceQuote = estimatedQuote
    if (!confirm('This will overwrite all Final quantities with the Estimate values. Continue?')) return

    clearAutoSaveTimer()
    if (autoSaveHideRef.current) {
      clearTimeout(autoSaveHideRef.current)
      autoSaveHideRef.current = null
    }
    setAutoSaveStatus('idle')
    setError(null)
    setSaved(false)

    const copiedValues     = initValues(sourceQuote)
    const copiedVariantSel = initVariantSel(sourceQuote, variantGroups)
    const copiedRearIrr    = sourceQuote?.includeRearSideIrrigation !== false
    const items = buildItemsPayload(copiedValues, copiedVariantSel)

    startTransition(async () => {
      savingRef.current = true
      const outcome = await trySave({
        lotId, siteId, stageId, quoteType,
        status: 'submitted',
        notes,
        items,
        includeRearSideIrrigation: copiedRearIrr,
      })
      savingRef.current = false
      if (!outcome.ok) {
        // Nothing on screen has changed yet — the copy just didn't happen.
        setError(`Copy from Estimate didn't save: ${outcome.message.replace(/ —.*$/, '')}. Try again.`)
      } else {
        setValues(copiedValues)
        setVariantSel(copiedVariantSel)
        setIncludeRearIrr(copiedRearIrr)
        setSaved(true)
        dirtyRef.current = false
        clearQuantDraft(lotId, quoteType)
        setPendingDraft(null)
      }
    })
  }

  // The first rear & side irrigation item gets the tick box just above it;
  // while unticked, those items show greyed out (and count as 0 in totals).
  const firstRearIrrId = allItems.find((i) => i.is_rear_side_irrigation)?.id ?? null
  function withRearIrrigation(item: TemplateItem, row: React.ReactNode): React.ReactNode {
    if (!item.is_rear_side_irrigation || row == null) return row
    return (
      <Fragment key={item.id}>
        {item.id === firstRearIrrId && (
          <label className={`flex items-center gap-2.5 px-4 py-2.5 border-b border-border-subtle bg-surface-raised text-sm font-medium text-fg-secondary ${disabled ? 'cursor-default' : 'cursor-pointer'}`}>
            <input
              type="checkbox"
              checked={includeRearIrr}
              onChange={toggleRearIrrigation}
              disabled={disabled}
              className="h-4 w-4 accent-green-700"
            />
            Include rear &amp; side irrigation
          </label>
        )}
        <div className={includeRearIrr ? '' : 'opacity-50'} aria-disabled={!includeRearIrr}>{row}</div>
      </Fragment>
    )
  }

  const isApproved = activeQuote?.status === 'approved'
  // Estimate is admin-only to edit (defense in depth — the tab is hidden from
  // non-admins entirely, and the server also rejects non-admin estimate saves).
  const canEditActiveTab    = canManage && (quoteType !== 'estimate' || isAdmin)
  const disabled            = isApproved || !canEditActiveTab
  const fineGradingDisabled = isApproved || !(canSupervise ?? canManage) || (quoteType === 'estimate' && !isAdmin)

  const colClass = isAdmin
    ? 'grid-cols-[1fr_100px_80px_80px]'
    : 'grid-cols-[1fr_100px]'

  return (
    <div className="space-y-4">

      {/* Last edited — admin only, always visible regardless of expand state */}
      {isAdmin && activeQuote?.lastEditedAt && (
        <p className="text-xs text-fg-muted">
          Last edited by {activeQuote.lastEditedByName ?? 'Unknown'} · {formatPerthDateTime(activeQuote.lastEditedAt)}
        </p>
      )}

      {/* Unsaved changes found on this device (failed save / app restarted) */}
      {pendingDraft && canEditActiveTab && !isApproved && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
          <span>
            Unsaved {quoteType === 'estimate' ? 'Estimate' : 'Final'} changes from {formatSavedTime(new Date(pendingDraft.savedAt))} are on this device.
          </span>
          <span className="flex gap-3">
            <button type="button" onClick={() => { restoreDraft(); setOpen(true) }} className="font-medium underline-offset-2 hover:underline">Restore</button>
            <button type="button" onClick={discardDraft} className="text-amber-800 underline-offset-2 hover:underline dark:text-amber-300">Discard</button>
          </span>
        </div>
      )}

      {/* Outer show/hide toggle */}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-2 rounded-lg border border-border bg-surface px-4 py-2 text-sm font-medium text-fg-secondary hover:bg-surface-raised transition-colors"
      >
        <svg
          className={`h-4 w-4 text-fg-muted transition-transform ${open ? '' : '-rotate-90'}`}
          fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
        </svg>
        {open ? 'Hide Quantities' : 'Show Quantities'}
      </button>

      {open && (<>

      {/* Estimate / Final toggle — Estimate hidden entirely for non-admins */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1 bg-surface-raised rounded-lg p-1 self-start w-fit">
          {(['estimate', 'final'] as const)
            .filter((type) => type !== 'estimate' || isAdmin)
            .map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => switchMode(type)}
                className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                  quoteType === type
                    ? 'bg-surface text-fg shadow-sm'
                    : 'text-fg-muted hover:text-fg-secondary'
                }`}
              >
                {type === 'estimate' ? 'Estimate' : 'Final'}
              </button>
            ))}
        </div>

        {/* Auto-save status — subtle, top-right of the quant sheet section */}
        {autoSaveStatus !== 'idle' && (
          <span
            className={`shrink-0 text-xs font-medium ${
              autoSaveStatus === 'error' || autoSaveStatus === 'retrying'
                ? 'text-amber-600'
                : autoSaveStatus === 'saved'
                  ? 'text-accent-fg'
                  : 'text-fg-muted'
            }`}
          >
            {autoSaveStatus === 'saving'
              ? 'Saving…'
              : autoSaveStatus === 'saved'
                ? 'Saved'
                : autoSaveStatus === 'retrying'
                  ? 'Save failed — retrying…'
                  : 'Auto-save failed — please save manually'}
          </span>
        )}
      </div>

      {/* Status badge — draft/submitted distinction removed; Approved still matters (locks editing) */}
      {isApproved && (
        <div>
          <span className="inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium bg-accent-dim text-accent-fg">
            Approved
          </span>
        </div>
      )}

      {/* Sections */}
      {(() => {
        let providenceWorksTotal = 0
        for (const item of allItems) {
          if (item.isClientExtra) continue
          if (item.unit_price == null) continue
          const qty = countedQty(item)
          if (qty == null || isNaN(qty)) continue
          providenceWorksTotal += qty * item.unit_price
        }
        return sections.map((section) => {
        if (!showClientExtras && section.isClientExtra) return null
        let sectionSubtotal = 0
        for (const item of section.items) {
          if (item.unit_price == null) continue
          const qty = countedQty(item)
          if (qty == null || isNaN(qty)) continue
          sectionSubtotal += qty * item.unit_price
        }
        return (
        <Fragment key={section.id}>
        <div className="rounded-xl border border-border bg-surface overflow-hidden">

          {/* Section header */}
          <div className="px-4 py-2.5 bg-surface-raised border-b border-border">
            <h3 className="text-sm font-semibold text-fg-secondary">{section.name}</h3>
          </div>

          {/* Column headers */}
          <div className={`grid gap-3 px-4 py-2 border-b border-border-subtle text-xs font-medium text-fg-muted ${colClass}`}>
            <span>Item</span>
            <span className="text-right">Qty</span>
            {isAdmin && <><span className="text-right">$/unit</span><span className="text-right">Total</span></>}
          </div>

          {/* Items */}
          {section.items.map((item) => withRearIrrigation(item, (() => {
            // Skip secondary variant items (rendered as part of the primary)
            if (secondaryIds.has(item.id)) return null

            const formula    = item.auto_calc_formula
            const variantM   = formula?.match(/^variant_group:(.+)$/)
            const groupName  = variantM?.[1]

            // Hide show_if_corner_lot items when corner lot is NO
            if (formula === 'show_if_corner_lot' && !isCornerLot) return null

            // ── Variant group ────────────────────────────────────────────────
            if (groupName) {
              const group      = variantGroups.get(groupName) ?? []
              const prefix     = commonPrefix(group.map((i) => i.name))
              const selectedId = variantSel[groupName] ?? group[0]?.id
              const selItem    = group.find((i) => i.id === selectedId) ?? group[0]
              const qtyVal     = values[selectedId] ?? ''
              const resolvedQty = parseFloat(qtyVal || '0') || 0
              const lineTotal  = isAdmin && selItem?.unit_price != null
                ? resolvedQty * selItem.unit_price
                : null

              return (
                <div key={item.id} className={`grid gap-3 px-4 py-3 border-b border-border-subtle items-start ${colClass}`}>
                  <div className="min-w-0 space-y-1.5">
                    <span className="text-sm text-fg-secondary">{prefix || item.name}</span>
                    <div className="flex flex-wrap gap-1">
                      {group.map((gi) => {
                        const label = prefix ? gi.name.slice(prefix.length).trim() : gi.name
                        return (
                          <button
                            key={gi.id}
                            type="button"
                            onClick={() => selectVariant(groupName, gi.id)}
                            disabled={disabled}
                            className={`rounded px-2 py-0.5 text-xs font-medium transition-colors ${
                              selectedId === gi.id
                                ? 'bg-green-700 text-white'
                                : 'bg-surface-raised text-fg-muted hover:bg-surface-raised'
                            } disabled:opacity-50`}
                          >
                            {label}
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  <div className="flex justify-end items-center gap-1 pt-0.5">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={qtyVal}
                      onChange={(e) => setVal(selectedId, e.target.value)}
                      disabled={disabled}
                      placeholder="0"
                      className="w-16 rounded-lg border border-border bg-surface px-2 py-2 text-sm text-fg text-right tabular-nums focus:border-green-600 focus:outline-none focus:ring-1 focus:ring-green-600 disabled:bg-surface-raised disabled:text-fg-muted"
                    />
                    <span className="text-xs text-fg-muted shrink-0">No.</span>
                  </div>

                  {isAdmin && (
                    <>
                      <div className="text-right text-sm text-fg-muted tabular-nums pt-0.5">
                        {selItem?.unit_price != null
                          ? `$${selItem.unit_price.toFixed(2)}`
                          : <span className="text-fg-muted">—</span>}
                      </div>
                      <div className="text-right text-sm font-medium text-fg-secondary tabular-nums pt-0.5">
                        {lineTotal != null
                          ? `$${lineTotal.toFixed(2)}`
                          : <span className="text-fg-muted">—</span>}
                      </div>
                    </>
                  )}
                </div>
              )
            }

            // ── ITEM (always included, no input) ────────────────────────────
            if (item.unit === 'ITEM') {
              const excluded  = !!item.is_rear_side_irrigation && !includeRearIrr
              const lineTotal = isAdmin && item.unit_price != null ? (excluded ? 0 : item.unit_price) : null
              return (
                <div key={item.id} className={`grid gap-3 px-4 py-3 border-b border-border-subtle items-center ${colClass}`}>
                  <span className={`text-sm ${excluded ? 'text-fg-muted line-through' : 'text-fg-secondary'}`}>{item.name}</span>
                  <div className="flex justify-end">
                    {excluded
                      ? <span className="text-xs font-medium text-fg-muted">Not included</span>
                      : <span className="text-xs font-medium text-green-600">✓ Included</span>}
                  </div>
                  {isAdmin && (
                    <>
                      <div className="text-right text-sm text-fg-muted tabular-nums">
                        {item.unit_price != null
                          ? `$${item.unit_price.toFixed(2)}`
                          : <span className="text-fg-muted">—</span>}
                      </div>
                      <div className="text-right text-sm font-medium text-fg-secondary tabular-nums">
                        {lineTotal != null
                          ? `$${lineTotal.toFixed(2)}`
                          : <span className="text-fg-muted">—</span>}
                      </div>
                    </>
                  )}
                </div>
              )
            }

            // ── Toggle (YES / NO) ───────────────────────────────────────────
            if (item.unit === 'toggle') {
              const isYes    = values[item.id] === '1'
              const lineTotal = isAdmin && isYes && item.unit_price != null && item.unit_price > 0
                ? item.unit_price
                : null
              return (
                <div key={item.id} className={`grid gap-3 px-4 py-3 border-b border-border-subtle items-center ${colClass}`}>
                  <div className="min-w-0">
                    <span className="text-sm text-fg-secondary">{item.name}</span>
                    {formula === 'corner_lot_flag' && (
                      <span className="ml-1.5 text-xs text-fg-muted">— controls corner lot items</span>
                    )}
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => toggle(item.id)}
                      disabled={disabled}
                      className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                        isYes ? 'bg-accent-dim text-accent-fg' : 'bg-surface-raised text-fg-muted'
                      } disabled:opacity-50`}
                    >
                      {isYes ? 'YES' : 'NO'}
                    </button>
                  </div>
                  {isAdmin && (
                    <>
                      <div className="text-right text-sm text-fg-muted tabular-nums">
                        {item.unit_price != null && item.unit_price > 0
                          ? `$${item.unit_price.toFixed(2)}`
                          : <span className="text-fg-muted">—</span>}
                      </div>
                      <div className="text-right text-sm font-medium text-fg-secondary tabular-nums">
                        {lineTotal != null
                          ? `$${lineTotal.toFixed(2)}`
                          : <span className="text-fg-muted">—</span>}
                      </div>
                    </>
                  )}
                </div>
              )
            }

            // ── Numeric input ───────────────────────────────────────────────
            const resolvedQty = parseFloat(values[item.id] || '0') || 0
            const lineTotal   = isAdmin && item.unit_price != null
              ? resolvedQty * item.unit_price
              : null
            const isFineGrading = item.name.toLowerCase().includes('fine grading')

            return (
              <div key={item.id} className={`grid gap-3 px-4 py-3 border-b border-border-subtle items-center ${colClass}`}>
                <span className="text-sm text-fg-secondary">{item.name}</span>
                <div className="flex justify-end items-center gap-1">
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={values[item.id] ?? ''}
                    onChange={(e) => setVal(item.id, e.target.value)}
                    disabled={isFineGrading ? fineGradingDisabled : disabled}
                    placeholder="0"
                    className="w-16 rounded-lg border border-border bg-surface px-2 py-2 text-sm text-fg text-right tabular-nums focus:border-green-600 focus:outline-none focus:ring-1 focus:ring-green-600 disabled:bg-surface-raised disabled:text-fg-muted"
                  />
                  <span className="text-xs text-fg-muted shrink-0">{item.unit}</span>
                </div>
                {isAdmin && (
                  <>
                    <div className="text-right text-sm text-fg-muted tabular-nums">
                      {item.unit_price != null
                        ? `$${item.unit_price.toFixed(2)}`
                        : <span className="text-fg-muted">—</span>}
                    </div>
                    <div className="text-right text-sm font-medium text-fg-secondary tabular-nums">
                      {lineTotal != null && lineTotal > 0
                        ? `$${lineTotal.toFixed(2)}`
                        : <span className="text-fg-muted">—</span>}
                    </div>
                  </>
                )}
              </div>
            )
          })()))}

          {/* Section subtotal — admin only, matching the $ column visibility rule */}
          {isAdmin && sectionSubtotal > 0 && (
            <div className="flex items-center justify-end gap-2 px-4 py-2 bg-surface-raised">
              <span className="text-xs font-medium text-fg-muted">Subtotal</span>
              <span className="text-sm font-semibold text-fg-secondary tabular-nums">${sectionSubtotal.toFixed(2)}</span>
            </div>
          )}
        </div>

        {/* Providence Works Total — sum of all non-client-extra sections,
            sits right after Rear & Side Lot (the last such section) and
            before Client Extras. Styled more prominently than the per-section
            subtotals above since it's the key summary figure before extras. */}
        {isAdmin && section.name === REAR_SECTION && providenceWorksTotal > 0 && (
          <div className="rounded-xl border border-border bg-surface px-4 py-3 flex items-center justify-between">
            <span className="text-sm font-bold text-fg-secondary">Providence Works Total</span>
            <span className="text-lg font-extrabold text-fg tabular-nums">${providenceWorksTotal.toFixed(2)}</span>
          </div>
        )}
        </Fragment>
        )
        })
      })()}

      {/* Admin: grand total */}
      {isAdmin && (() => {
        let grandTotal = 0
        for (const item of allItems) {
          if (!showClientExtras && item.isClientExtra) continue
          if (item.unit_price == null) continue
          const qty = countedQty(item)
          if (qty == null || isNaN(qty)) continue
          grandTotal += qty * item.unit_price
        }
        return grandTotal > 0 ? (
          <div className="rounded-xl border border-border bg-surface px-4 py-3 flex items-center justify-between">
            <span className="text-sm font-medium text-fg-secondary">Estimated total</span>
            <span className="text-lg font-bold text-fg">${grandTotal.toFixed(2)}</span>
          </div>
        ) : null
      })()}

      {/* Notes */}
      {canEditActiveTab && !isApproved && (
        <div>
          <label className="block text-sm font-medium text-fg-secondary mb-1">Notes</label>
          <textarea
            value={notes}
            onChange={(e) => { setSaved(false); scheduleAutoSave(); setNotes(e.target.value) }}
            rows={3}
            placeholder="Any notes about this quantity takeoff…"
            className="block w-full rounded-lg border border-border bg-surface px-3 py-2.5 text-sm text-fg placeholder:text-fg-muted shadow-sm focus:border-green-600 focus:outline-none focus:ring-1 focus:ring-green-600 resize-none"
          />
        </div>
      )}

      {error && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
      )}
      {saved && (
        <p className="rounded-lg bg-accent-dim px-3 py-2 text-sm text-accent-fg">Saved successfully.</p>
      )}
      {notice && (
        <p className="flex items-start justify-between gap-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss" className="shrink-0">✕</button>
        </p>
      )}

      {/* Recalculate plants button — estimate mode only */}
      {quoteType === 'estimate' && plantRatios && !disabled && (
        <button
          type="button"
          onClick={recalculatePlants}
          className="w-full rounded-lg border border-green-200 bg-accent-dim px-3 py-2 text-xs font-medium text-accent-fg hover:bg-accent-dim transition-colors"
        >
          Recalculate plants from garden bed
        </button>
      )}

      {/* Copy from Estimate into the Final tab — only when the Estimate has
          data (the Estimate is RLS-hidden from non-admins, so in practice
          admin-only), hidden once approved */}
      {canEditActiveTab && !isApproved && quoteType === 'final' && hasEstimateData && (
        <button
          type="button"
          onClick={copyFromEstimate}
          disabled={isPending}
          className="w-full rounded-lg border border-border bg-surface px-4 py-2.5 text-sm font-medium text-fg-secondary hover:bg-surface-raised disabled:opacity-50 transition-colors"
        >
          Copy from Estimate
        </button>
      )}

      {/* Actions */}
      {canEditActiveTab && !isApproved && (
        <button
          type="button"
          onClick={handleSave}
          disabled={isPending}
          className="w-full rounded-lg bg-green-700 px-4 py-3 text-sm font-medium text-white hover:bg-green-800 disabled:opacity-50"
        >
          {isPending ? 'Saving…' : 'Save'}
        </button>
      )}

      </>)}
    </div>
  )
}
