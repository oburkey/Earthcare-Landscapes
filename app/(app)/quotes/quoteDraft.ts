// Quote builder form state, its change fingerprint, and the local draft
// kept on the device (localStorage) so edits survive a refresh, crash or
// failed save. Client-only helpers — every storage call is wrapped so a
// full or blocked localStorage never breaks the builder.

import type { CustomTotalLine, QuoteSection } from './QuotesView'

export type QuoteFormState = {
  siteId: string
  stageId: string
  reference: string
  description: string
  status: 'draft' | 'sent' | 'accepted'
  sections: QuoteSection[]
  notes: string
  overrideTotal: number | null
  hideTotal: boolean
  customTotals: CustomTotalLine[]
}

export type QuoteDraft = {
  form: QuoteFormState
  savedAt: string // ISO
}

// Everything that gets saved, minus DB ids and drag-and-drop uids (those
// change on every save without the content changing). Two forms with the
// same fingerprint save to the same quote.
export function fingerprintQuote(form: QuoteFormState): string {
  return JSON.stringify({
    siteId: form.siteId,
    stageId: form.stageId,
    reference: form.reference,
    description: form.description,
    status: form.status,
    notes: form.notes,
    overrideTotal: form.overrideTotal,
    hideTotal: form.hideTotal,
    customTotals: form.customTotals,
    sections: form.sections.map((s) => ({
      name: s.name,
      orderIndex: s.orderIndex,
      overrideSubtotal: s.overrideSubtotal ?? null,
      excludeFromTotal: !!s.excludeFromTotal,
      items: s.items.map((i) => ({
        description: i.description,
        qty: i.qty,
        unit: i.unit,
        rate: i.rate,
        orderIndex: i.orderIndex,
      })),
    })),
  })
}

// 'new' for an unsaved quote, otherwise the quote id.
function draftKey(quoteKey: string): string {
  return `quotes.draft.${quoteKey}`
}

// DB ids are stripped: by the time a draft is restored, a later save may
// have replaced those rows. Rows without ids are simply recreated on the
// next save (and skipped by drag-and-drop DB writes until then).
export function writeDraft(quoteKey: string, form: QuoteFormState): void {
  const draft: QuoteDraft = {
    form: {
      ...form,
      sections: form.sections.map((s) => ({ ...s, id: undefined, items: s.items.map((i) => ({ ...i, id: undefined })) })),
    },
    savedAt: new Date().toISOString(),
  }
  try {
    window.localStorage.setItem(draftKey(quoteKey), JSON.stringify(draft))
  } catch {
    // Storage full or unavailable — the server save is still the source of truth.
  }
}

export function readDraft(quoteKey: string): QuoteDraft | null {
  try {
    const raw = window.localStorage.getItem(draftKey(quoteKey))
    if (!raw) return null
    const draft = JSON.parse(raw) as QuoteDraft
    if (!draft?.form || !Array.isArray(draft.form.sections) || typeof draft.savedAt !== 'string') return null
    return draft
  } catch {
    return null
  }
}

export function clearDraft(quoteKey: string): void {
  try {
    window.localStorage.removeItem(draftKey(quoteKey))
  } catch {
    // ignore
  }
}

// "2:41pm" today, "3 Dec 2:41pm" otherwise — Australia/Perth.
export function formatSavedTime(date: Date): string {
  const tz = 'Australia/Perth'
  const time = date.toLocaleTimeString('en-AU', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\s/g, '').toLowerCase()
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: tz })
  if (day(date) === day(new Date())) return time
  return `${date.toLocaleDateString('en-AU', { timeZone: tz, day: 'numeric', month: 'short' })} ${time}`
}
