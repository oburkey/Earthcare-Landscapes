// Local draft of a lot quant sheet, kept on the device (localStorage) so
// numbers survive a failed save, a crash, or iOS reloading the app after it
// was in the background. Client-only; every storage call is wrapped so a
// full or blocked localStorage never breaks the quant sheet.
//
// The server save is always the source of truth — a draft is only offered
// back (Restore / Discard) when it differs from what the server has.

import type { QuoteType } from './quote-actions'

export type QuantFormState = {
  values: Record<string, string>
  variantSel: Record<string, string>
  notes: string
  // "Include rear & side irrigation"; missing (older drafts) = ticked.
  includeRearSideIrrigation?: boolean
}

export type QuantDraft = {
  form: QuantFormState
  savedAt: string // ISO
}

function draftKey(lotId: string, quoteType: QuoteType): string {
  return `lotQuant.draft.${lotId}.${quoteType}`
}

// Stable comparison of two forms — key order doesn't matter, and an empty
// value is the same as no value.
export function fingerprintQuant(form: QuantFormState): string {
  const clean = (o: Record<string, string>) =>
    Object.keys(o).filter((k) => o[k] !== '' && o[k] != null).sort().map((k) => [k, o[k]])
  return JSON.stringify({
    v: clean(form.values),
    s: clean(form.variantSel),
    n: form.notes.trim(),
    r: form.includeRearSideIrrigation !== false,
  })
}

export function writeQuantDraft(lotId: string, quoteType: QuoteType, form: QuantFormState): void {
  const draft: QuantDraft = { form, savedAt: new Date().toISOString() }
  try {
    window.localStorage.setItem(draftKey(lotId, quoteType), JSON.stringify(draft))
  } catch {
    // Storage full or unavailable — the server save still runs.
  }
}

export function readQuantDraft(lotId: string, quoteType: QuoteType): QuantDraft | null {
  try {
    const raw = window.localStorage.getItem(draftKey(lotId, quoteType))
    if (!raw) return null
    const draft = JSON.parse(raw) as QuantDraft
    const f = draft?.form
    if (!f || typeof f.values !== 'object' || typeof f.variantSel !== 'object' || typeof f.notes !== 'string' || typeof draft.savedAt !== 'string') return null
    return draft
  } catch {
    return null
  }
}

export function clearQuantDraft(lotId: string, quoteType: QuoteType): void {
  try {
    window.localStorage.removeItem(draftKey(lotId, quoteType))
  } catch {
    // ignore
  }
}
