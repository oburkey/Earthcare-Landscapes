'use client'

import { runSafely } from '@/lib/safeAction'
import { saveBlob } from '@/lib/saveFile'
import { Fragment, useEffect, useMemo, useOptimistic, useRef, useState, useTransition } from 'react'
import {
  saveQuote, deleteQuote, getStagesForSite, convertQuoteToExtraJob,
  reorderQuoteSections, reorderQuoteLineItems,
} from './actions'
import type { SavedQuoteIds } from './actions'
import {
  fingerprintQuote, readDraft, writeDraft, clearDraft, formatSavedTime,
  type QuoteDraft, type QuoteFormState,
} from './quoteDraft'
import { announceAppUpdated, isStaleDeployError } from '@/lib/staleDeploy'
import { useUnsavedChangesGuard } from '@/lib/useUnsavedChangesGuard'
import { LOGO_DATA_URL } from '@/lib/pdfAssets'
import { LABOUR_HOURLY_RATE, BOBCAT_HOURLY_RATE } from '@/lib/pricingPresets'
import {
  SortableSections, SortableSectionCard, SortableItems, SortableRow, SortableTotalDivider, DragHandle, EmptySectionNotice,
  newUid, withUids, sectionLabel, dividerIndex,
} from '@/app/_components/SortableSections'
import Modal from '@/app/_components/Modal'
import { calcItemsTotal, calcSectionSubtotal, calcGrandTotal } from '@/lib/quoteTotals'

// ── Types ─────────────────────────────────────────────────────────────────────

export type QuoteLineItem = {
  id?: string
  description: string
  qty: number
  unit: string
  rate: number
  orderIndex: number
  // Client-only drag-and-drop key (never saved) — see SortableSections.
  uid?: string
}

export type QuoteSection = {
  id?: string
  uid?: string
  name: string
  orderIndex: number
  items: QuoteLineItem[]
  // Manual override for this section's subtotal — null/undefined means use
  // the calculated sum of items. Optional so call sites that build a
  // QuoteSection without an override (presets, the extra-job source-quote
  // PDF) don't need to be touched.
  overrideSubtotal?: number | null
  // Optional section, dragged below the builder's total divider: listed
  // with its own subtotal but not counted in the grand total. Sections are
  // always ordered included-first (see page.tsx).
  excludeFromTotal?: boolean
}

export type CustomTotalLine = {
  label: string
  amount: number
}

export type QuoteRow = {
  id: string
  siteId: string | null
  siteName: string | null
  stageId: string | null
  stageName: string | null
  reference: string
  description: string
  status: 'draft' | 'sent' | 'accepted'
  sections: QuoteSection[]
  notes: string
  createdAt: string
  // quotes.updated_at as loaded — save_quote refuses the save if it has
  // changed since (someone else saved the quote).
  updatedAt: string | null
  // Manual override for the quote's grand total — null means use the
  // calculated sum of (possibly overridden) section subtotals.
  overrideTotal: number | null
  // When true, the standard "Total (ex GST)" row is omitted from the
  // builder and PDF — independent of custom total lines below.
  hideTotal: boolean
  // Free-form extra total rows (e.g. "Total with Option A (ex GST)") shown
  // at the bottom of the PDF regardless of hideTotal.
  customTotals: CustomTotalLine[]
}

export type SiteOption = {
  id: string
  name: string
}

export type QuotePreset = {
  id: string
  name: string
  description: string | null
  sections: QuoteSection[]
}

export type ConversionInfo = {
  extraJobId: string
  stageName: string
  siteId: string
  stageId: string
}

export type ConversionMap = Record<string, ConversionInfo>

type Filter = 'all' | 'draft' | 'sent' | 'accepted'

// ── Save status / auto-save ───────────────────────────────────────────────────

type SaveStatus =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved'; at: Date }
  | { kind: 'failed' }

type SaveOutcome =
  | { ok: true; id: string; sectionIds: SavedQuoteIds; updatedAt: string }
  | { ok: false; message: string; stale?: boolean; conflict?: boolean }

// Server auto-save runs this long after the last edit (existing quotes only —
// a new quote is only created on the server when "Save quote" is clicked).
const AUTO_SAVE_DELAY_MS = 10_000
// Retry delay after a failed auto-save.
const AUTO_SAVE_RETRY_MS = 30_000
// Local draft is written this long after the last edit.
const DRAFT_DELAY_MS = 2_000

const LEAVE_MESSAGE =
  'This quote has unsaved changes. Leave anyway?\n\nA draft is kept on this device and will be offered when you reopen the quote.'

const KEPT_NOTE = 'Your changes are still here and a copy is kept on this device.'

// ── Helpers ───────────────────────────────────────────────────────────────────

// "Saved 2:41pm" / "Unsaved changes" / "Save failed" next to the builder's
// title and its Save button.
function SaveStatusLabel({ status, dirty, isNew, draftPending }: {
  status: SaveStatus
  dirty: boolean
  isNew: boolean
  draftPending: boolean
}) {
  let text: string
  let tone: string
  if (status.kind === 'saving') {
    text = 'Saving…'; tone = 'text-fg-muted'
  } else if (status.kind === 'failed') {
    text = 'Save failed'; tone = 'text-red-600 dark:text-red-400 font-medium'
  } else if (draftPending) {
    text = 'Auto-save paused'; tone = 'text-amber-700 dark:text-amber-400'
  } else if (dirty) {
    text = isNew ? 'Unsaved changes · not saved until you click Save quote' : 'Unsaved changes'
    tone = 'text-amber-700 dark:text-amber-400 font-medium'
  } else if (status.kind === 'saved') {
    text = `Saved ${formatSavedTime(status.at)}`; tone = 'text-green-700 dark:text-green-400'
  } else {
    text = isNew ? 'Not saved yet' : 'No unsaved changes'; tone = 'text-fg-muted'
  }
  return <span role="status" aria-live="polite" className={`text-xs ${tone}`}>{text}</span>
}

function fmt(n: number): string {
  return '$' + n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function statusLabel(s: string): string {
  if (s === 'accepted') return 'Accepted'
  if (s === 'sent') return 'Sent'
  return 'Draft'
}

function statusClass(s: string): string {
  if (s === 'accepted') return 'bg-accent-dim text-accent-fg'
  if (s === 'sent') return 'bg-blue-100 text-blue-700'
  return 'bg-surface-raised text-fg-muted'
}

function slug(...parts: (string | null | undefined)[]): string {
  return parts
    .filter((p) => p != null && p !== '')
    .map((p) => String(p).trim().replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, ''))
    .join('-') || 'Quote'
}

function emptyLine(orderIndex: number): QuoteLineItem {
  return { description: '', qty: 1, unit: 'hr', rate: 0, orderIndex, uid: newUid() }
}

function emptySection(orderIndex: number): QuoteSection {
  return { name: '', orderIndex, items: [emptyLine(0)], overrideSubtotal: null, uid: newUid() }
}

// Renumbers orderIndex to match array position — called after any
// add/remove/reorder so persisted order always matches display order.
function reindex<T extends { orderIndex: number }>(arr: T[]): T[] {
  return arr.map((item, i) => ({ ...item, orderIndex: i }))
}

// ── PDF ───────────────────────────────────────────────────────────────────────

const QUOTE_STYLES = `
<style>
.html2pdf__container * { box-sizing: border-box; margin: 0; padding: 0; }
.html2pdf__container { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #111; background: white; }
.html2pdf__container .quote-page { padding: 38px 32px 48px; }
.html2pdf__container .hdr { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 26px; padding-bottom: 14px; border-bottom: 2px solid #111; }
.html2pdf__container .hdr-left .label { font-size: 20px; font-weight: bold; letter-spacing: 0.03em; margin-bottom: 8px; }
.html2pdf__container .hdr-left .site { font-size: 13px; font-weight: bold; margin-bottom: 3px; }
.html2pdf__container .hdr-left .ref { font-size: 11px; font-weight: bold; color: #222; margin: 2px 0; }
.html2pdf__container .hdr-left .sub { font-size: 10px; color: #555; margin-top: 2px; }
.html2pdf__container .hdr-right img { max-width: 130px; max-height: 55px; object-fit: contain; display: block; }
.html2pdf__container table { width: 100%; border-collapse: collapse; }
.html2pdf__container thead th { font-size: 9px; text-transform: uppercase; letter-spacing: 0.05em; color: #555; padding: 8px; border-bottom: 2px solid #bbb; text-align: left; white-space: nowrap; }
.html2pdf__container thead th.r { text-align: right; }
.html2pdf__container td { padding: 7px 8px; border-bottom: 1px solid #eee; vertical-align: top; }
.html2pdf__container td.r { text-align: right; white-space: nowrap; }
.html2pdf__container td.n { color: #888; font-size: 10px; white-space: nowrap; }
.html2pdf__container tr.sec td { background: #f5f5f5; font-weight: 600; padding-top: 8px; padding-bottom: 8px; border-top: 1px solid #ddd; border-bottom: 1px solid #ddd; }
.html2pdf__container tr.subtotal td { background: #fafafa; font-weight: 600; padding-top: 8px; padding-bottom: 8px; border-top: 1px solid #ddd; border-bottom: 1px solid #ddd; }
.html2pdf__container tr.subtotal .gst-breakdown { font-weight: 500; font-size: 9px; color: #555; white-space: nowrap; }
.html2pdf__container tr.grand td { background: #f0f0f0; font-weight: bold; font-size: 12px; border-top: 3px solid #999; padding: 11px 8px; }
.html2pdf__container tr.grand .gst-breakdown { font-size: 10px; color: #555; font-weight: 500; white-space: nowrap; }
.html2pdf__container tr.opt-hdr td { padding: 22px 8px 8px; font-weight: bold; font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: #444; border-bottom: 2px solid #bbb; }
.html2pdf__container .quote-notes { margin-top: 18px; padding: 10px 12px; background: #f9f9f9; border: 1px solid #e8e8e8; font-size: 10px; color: #444; white-space: pre-wrap; line-height: 1.5; page-break-inside: avoid; break-inside: avoid; }
.html2pdf__container .quote-notes .notes-lbl { font-size: 9px; font-weight: bold; text-transform: uppercase; color: #888; letter-spacing: 0.05em; margin-bottom: 4px; }
.html2pdf__container .note { margin-top: 20px; font-size: 9px; color: #999; }
</style>`

// Renders an amount cell for a subtotal / grand-total row — a plain figure
// when GST is excluded, or a compact "Ex GST / GST / Inc GST" inline
// breakdown (still one cell, not a separate row) when included.
function gstAwareAmountCell(exGst: number, includeGst: boolean): string {
  if (!includeGst) return fmt(exGst)
  const gst = exGst * 0.1
  const incGst = exGst + gst
  return `<span class="gst-breakdown">Ex GST ${fmt(exGst)} · GST ${fmt(gst)} · Inc GST ${fmt(incGst)}</span>`
}

// Section header is only rendered when the section has an explicit name —
// unnamed sections show their items with no header row. The subtotal row
// sits after the last item (not inline with the header) and only appears
// when the quote has 2+ sections (a single section's subtotal would just
// duplicate the grand total).
// Sections with no line items are left out of the PDF entirely — unless
// they carry a subtotal override, since that still counts toward the total.
function pdfSections(sections: QuoteSection[]): QuoteSection[] {
  return sections.filter((s) => s.items.length > 0 || s.overrideSubtotal != null)
}

// Optional sections render after the total row(s) under their own heading,
// each always with its own subtotal (none of them count toward the total).
const OPTIONAL_HEADING = 'Optional items — not included in total'

function splitPdfSections(sections: QuoteSection[]): { included: QuoteSection[]; optional: QuoteSection[] } {
  const visible = pdfSections(sections)
  return {
    included: visible.filter((s) => !s.excludeFromTotal),
    optional: visible.filter((s) => s.excludeFromTotal),
  }
}

// hidePricing drops the Rate/Total cells and the subtotal row, leaving a
// 4-column scope-of-works table (#, description, qty, unit).
function quoteSectionRows(section: QuoteSection, includeGst: boolean, showSubtotal: boolean, hidePricing: boolean = false): string {
  const cols = hidePricing ? 4 : 6
  const subtotal = calcSectionSubtotal(section)
  const rows = section.items.map((item, i) => {
    const lineTotal = (item.qty || 0) * (item.rate || 0)
    const pricingCells = hidePricing ? '' : `
        <td class="r">${item.rate > 0 ? fmt(item.rate) : '—'}</td>
        <td class="r">${lineTotal > 0 ? fmt(lineTotal) : '—'}</td>`
    return `
      <tr>
        <td class="n">${i + 1}</td>
        <td>${item.description || ''}</td>
        <td class="r">${item.qty != null ? item.qty : ''}</td>
        <td>${item.unit || ''}</td>${pricingCells}
      </tr>`
  }).join('')
  const header = section.name.trim() ? `<tr class="sec"><td colspan="${cols}">${section.name}</td></tr>` : ''
  const subtotalRow = showSubtotal && !hidePricing
    ? `<tr class="subtotal"><td colspan="5">Subtotal</td><td class="r">${gstAwareAmountCell(subtotal, includeGst)}</td></tr>`
    : ''
  return `
    ${header}
    ${rows || `<tr><td colspan="${cols}" style="color:#aaa;font-style:italic;padding:6px">No line items</td></tr>`}
    ${subtotalRow}`
}

export function buildQuoteHtml(
  siteName: string | null,
  reference: string,
  description: string,
  sections: QuoteSection[],
  notes: string,
  logoSrc: string,
  includeGst: boolean,
  overrideTotal: number | null = null,
  hideTotal: boolean = false,
  customTotals: CustomTotalLine[] = [],
  // Export-only "Scope of Works" view: no rates, line totals, subtotals,
  // totals or $ amounts anywhere. Never saved on the quote.
  hidePricing: boolean = false
): string {
  const date = new Date().toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' })
  const grandTotal = calcGrandTotal(sections, overrideTotal)
  const split = splitPdfSections(sections)
  // A section with no items is only kept for its subtotal override — with
  // pricing hidden there's nothing left to show for it.
  const hasItems = (s: QuoteSection) => s.items.length > 0
  const included = hidePricing ? split.included.filter(hasItems) : split.included
  const optional = hidePricing ? split.optional.filter(hasItems) : split.optional
  const showSectionSubtotals = included.length >= 2
  const cols = hidePricing ? 4 : 6

  const rows = included.map((s) => quoteSectionRows(s, includeGst, showSectionSubtotals, hidePricing)).join('')
  const optionalHtml = optional.length === 0 ? '' : `
      <tr class="opt-hdr"><td colspan="${cols}">${OPTIONAL_HEADING}</td></tr>
      ${optional.map((s) => quoteSectionRows(s, includeGst, true, hidePricing)).join('')}`

  const totalRowHtml = hideTotal || hidePricing ? '' : `
      <tr class="grand">
        <td colspan="5">Total (ex GST)</td>
        <td class="r">${gstAwareAmountCell(grandTotal, includeGst)}</td>
      </tr>`
  const customTotalsHtml = hidePricing ? '' : customTotals.map((ct) => `
      <tr class="grand">
        <td colspan="5">${ct.label || ''}</td>
        <td class="r">${fmt(ct.amount)}</td>
      </tr>`).join('')

  return `${QUOTE_STYLES}
<div class="quote-page">
  <div class="hdr">
    <div class="hdr-left">
      <div class="label">${hidePricing ? 'Scope of Works' : 'Quote'}</div>
      ${siteName ? `<div class="site">${siteName}</div>` : ''}
      ${reference ? `<div class="ref">${reference}</div>` : ''}
      ${description ? `<div class="sub">${description}</div>` : ''}
      <div class="sub">${date}</div>
    </div>
    <div class="hdr-right">
      ${logoSrc ? `<img src="${logoSrc}" alt="Earthcare Landscapes" />` : ''}
    </div>
  </div>
  <table>
    <thead>
      <tr>
        <th>#</th>
        <th>Description</th>
        <th class="r">Qty</th>
        <th>Unit</th>${hidePricing ? '' : `
        <th class="r">Rate</th>
        <th class="r">Total</th>`}
      </tr>
    </thead>
    <tbody>
      ${rows || optionalHtml ? rows : `<tr><td colspan="${cols}" style="color:#aaa;font-style:italic;padding:6px">No sections</td></tr>`}
      ${totalRowHtml}
      ${customTotalsHtml}
      ${optionalHtml}
    </tbody>
  </table>
  ${notes ? `<div class="quote-notes"><div class="notes-lbl">Notes / Conditions</div>${notes.replace(/\n/g, '<br>')}</div>` : ''}
</div>`
}

// ── Combined PDF ──────────────────────────────────────────────────────────────

const COMBINED_STYLES = `
<style>
.html2pdf__container * { box-sizing: border-box; margin: 0; padding: 0; }
.html2pdf__container { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #111; background: white; }
.html2pdf__container .combined-page { padding: 38px 32px 48px; }
.html2pdf__container .quote-section { margin-top: 32px; padding-top: 26px; border-top: 1px solid #ddd; }
.html2pdf__container .doc-hdr { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 26px; padding-bottom: 14px; border-bottom: 2px solid #111; }
.html2pdf__container .doc-hdr-left .main-label { font-size: 22px; font-weight: bold; letter-spacing: 0.03em; margin-bottom: 4px; }
.html2pdf__container .doc-hdr-left .sub { font-size: 10px; color: #555; }
.html2pdf__container .doc-hdr-right img { max-width: 130px; max-height: 55px; object-fit: contain; display: block; }
.html2pdf__container .sec-hdr { margin-bottom: 14px; padding-bottom: 10px; border-bottom: 1px solid #ddd; }
.html2pdf__container .sec-title { font-size: 13px; font-weight: bold; color: #111; margin-bottom: 2px; }
.html2pdf__container .sec-desc { font-size: 10px; color: #555; }
.html2pdf__container .sec-notes { margin-top: 10px; padding: 8px 10px; background: #f9f9f9; border: 1px solid #e8e8e8; font-size: 10px; color: #444; white-space: pre-wrap; line-height: 1.5; page-break-inside: avoid; break-inside: avoid; }
.html2pdf__container table { width: 100%; border-collapse: collapse; }
.html2pdf__container thead th { font-size: 9px; text-transform: uppercase; letter-spacing: 0.05em; color: #555; padding: 8px; border-bottom: 2px solid #bbb; text-align: left; white-space: nowrap; }
.html2pdf__container thead th.r { text-align: right; }
.html2pdf__container td { padding: 7px 8px; border-bottom: 1px solid #eee; vertical-align: top; }
.html2pdf__container td.r { text-align: right; white-space: nowrap; }
.html2pdf__container td.n { color: #888; font-size: 10px; white-space: nowrap; }
.html2pdf__container tr.sec td { background: #f5f5f5; font-weight: 600; padding-top: 8px; padding-bottom: 8px; border-top: 1px solid #ddd; border-bottom: 1px solid #ddd; }
.html2pdf__container tr.subtotal td { background: #fafafa; font-weight: 600; padding-top: 8px; padding-bottom: 8px; border-top: 1px solid #ddd; border-bottom: 1px solid #ddd; }
.html2pdf__container tr.grand td { background: #f0f0f0; font-weight: bold; font-size: 12px; border-top: 3px solid #999; padding: 11px 8px; }
.html2pdf__container tr.opt-hdr td { padding: 22px 8px 8px; font-weight: bold; font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: #444; border-bottom: 2px solid #bbb; }
</style>`

function buildCombinedQuotesPdf(selectedQuotes: QuoteRow[], logoSrc: string): string {
  const date = new Date().toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' })
  let grandTotal = 0

  const quoteBlocks = selectedQuotes.map((q, idx) => {
    const quoteTotal = calcGrandTotal(q.sections, q.overrideTotal)
    grandTotal += quoteTotal
    const { included, optional } = splitPdfSections(q.sections)
    const showSectionSubtotals = included.length >= 2

    const renderSection = (section: QuoteSection, showSubtotal: boolean) => {
      const subtotal = calcSectionSubtotal(section)
      const rows = section.items.map((item, i) => {
        const lineTotal = (item.qty || 0) * (item.rate || 0)
        return `
          <tr>
            <td class="n">${i + 1}</td>
            <td>${item.description || ''}</td>
            <td class="r">${item.qty != null ? item.qty : ''}</td>
            <td>${item.unit || ''}</td>
            <td class="r">${item.rate > 0 ? fmt(item.rate) : '—'}</td>
            <td class="r">${lineTotal > 0 ? fmt(lineTotal) : '—'}</td>
          </tr>`
      }).join('')
      const header = section.name.trim() ? `<tr class="sec"><td colspan="6">${section.name}</td></tr>` : ''
      const subtotalRow = showSubtotal
        ? `<tr class="subtotal"><td colspan="5">Subtotal</td><td class="r">${fmt(subtotal)}</td></tr>`
        : ''
      return `
        ${header}
        ${rows}
        ${subtotalRow}`
    }

    const sectionRows = included.map((s) => renderSection(s, showSectionSubtotals)).join('')
    const optionalRows = optional.length === 0 ? '' : `
          <tr class="opt-hdr"><td colspan="6">${OPTIONAL_HEADING}</td></tr>
          ${optional.map((s) => renderSection(s, true)).join('')}`

    const sectionTitle = [q.siteName, q.reference].filter(Boolean).join(' — ')

    return `<div${idx > 0 ? ' class="quote-section"' : ''}>
      ${idx === 0 ? `
        <div class="doc-hdr">
          <div class="doc-hdr-left">
            <div class="main-label">Quotes</div>
            <div class="sub">${date}</div>
          </div>
          <div class="doc-hdr-right">
            ${logoSrc ? `<img src="${logoSrc}" alt="Earthcare Landscapes" />` : ''}
          </div>
        </div>` : ''}
      <div class="sec-hdr">
        ${sectionTitle ? `<div class="sec-title">${sectionTitle}</div>` : ''}
        ${q.description ? `<div class="sec-desc">${q.description}</div>` : ''}
      </div>
      <table>
        <thead>
          <tr>
            <th>#</th><th>Description</th>
            <th class="r">Qty</th><th>Unit</th>
            <th class="r">Rate</th><th class="r">Total</th>
          </tr>
        </thead>
        <tbody>
          ${sectionRows || optionalRows ? sectionRows : '<tr><td colspan="6" style="color:#aaa;font-style:italic;padding:6px">No sections</td></tr>'}
          ${q.hideTotal ? '' : `
          <tr class="subtotal">
            <td colspan="5">Quote total</td>
            <td class="r">${fmt(quoteTotal)}</td>
          </tr>`}
          ${q.customTotals.map((ct) => `
          <tr class="subtotal">
            <td colspan="5">${ct.label || ''}</td>
            <td class="r">${fmt(ct.amount)}</td>
          </tr>`).join('')}
          ${optionalRows}
        </tbody>
      </table>
      ${q.notes ? `<div class="sec-notes">${q.notes.replace(/\n/g, '<br>')}</div>` : ''}
    </div>`
  }).join('')

  return `${COMBINED_STYLES}
<div class="combined-page">
  ${quoteBlocks}
  <table style="margin-top:16px">
    <tbody>
      <tr class="grand">
        <td colspan="5">Total (ex GST)</td>
        <td class="r">${fmt(grandTotal)}</td>
      </tr>
    </tbody>
  </table>
</div>`
}

export async function downloadPDF(
  contentHtml: string,
  filename: string,
  onError: (msg: string) => void,
  onDone: () => void
) {
  const el = document.createElement('div')
  el.innerHTML = contentHtml
  try {
    const { default: html2pdf } = await import('html2pdf.js')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pdfBlob: Blob = await (html2pdf() as any)
      .set({
        margin:      0,
        filename,
        image:       { type: 'jpeg', quality: 0.97 },
        html2canvas: { scale: 2, useCORS: true, logging: false, backgroundColor: '#ffffff' },
        jsPDF:       { unit: 'mm', format: 'a4', orientation: 'portrait' },
        pagebreak:   { mode: ['css', 'legacy'] },
      })
      .from(el)
      .toPdf()
      // html2pdf slices its single rendered canvas into page-height chunks
      // using Math.ceil(totalHeight / pageHeight) — a page-break-inside:avoid
      // push (or any sub-pixel rounding between the pre-render page height
      // and the post-render canvas page height) can leave a final slice
      // that's only a few px tall, producing an all-but-blank trailing page.
      // Drop it when the leftover is under ~3% of a full page.
      .then(function trimBlankTrailingPage(this: {
        prop: { canvas: HTMLCanvasElement; pageSize: { inner: { ratio: number } }; pdf: { internal: { getNumberOfPages(): number }; deletePage(n: number): void } }
      }) {
        const { canvas, pageSize, pdf } = this.prop
        const pxPageHeight = Math.floor(canvas.width * pageSize.inner.ratio)
        const remainder = canvas.height % pxPageHeight
        const nPages = pdf.internal.getNumberOfPages()
        if (nPages > 1 && remainder > 0 && remainder < pxPageHeight * 0.03) {
          pdf.deletePage(nPages)
        }
      })
      .outputPdf('blob')
    // Download on desktop, share sheet on iPhone / iPad.
    await saveBlob(pdfBlob, filename)
  } catch {
    onError('Failed to generate PDF. Please try again.')
  } finally {
    onDone()
  }
}

// ── Main component ────────────────────────────────────────────────────────────

export default function QuotesView({
  initialQuotes,
  sites,
  presets,
  canEdit,
  isAdmin,
  tableExists,
  initialConversions,
}: {
  initialQuotes: QuoteRow[]
  sites: SiteOption[]
  presets: QuotePreset[]
  canEdit: boolean
  isAdmin: boolean
  tableExists: boolean
  initialConversions: ConversionMap
}) {
  const [quotes, setQuotes]     = useState<QuoteRow[]>(initialQuotes)
  const [filter, setFilter]     = useState<Filter>('all')
  const [pickerOpen, setPickerOpen] = useState(false)
  // 'all' | 'unlinked' | a site id — persisted so the chosen site sticks
  // across visits. Lazy-init reads localStorage directly; since this only
  // ever affects a client-side filter (not the initial server-rendered
  // list), there's no SSR/hydration mismatch to worry about.
  const [siteFilter, setSiteFilter] = useState<string>(() => {
    if (typeof window === 'undefined') return 'all'
    return window.localStorage.getItem('quotes.siteFilter') ?? 'all'
  })

  function handleSiteFilterChange(value: string) {
    setSiteFilter(value)
    window.localStorage.setItem('quotes.siteFilter', value)
  }

  // 'list' | 'new' | quote id being edited
  const [view, setView]         = useState<'list' | 'new' | string>('list')

  // Builder form state
  const [siteId, setSiteId]           = useState('')
  const [stageId, setStageId]         = useState('')
  const [reference, setReference]     = useState('')
  const [description, setDescription] = useState('')
  const [status, setStatus]           = useState<'draft' | 'sent' | 'accepted'>('draft')
  const [sections, setSections]       = useState<QuoteSection[]>([emptySection(0)])
  const [notes, setNotes]             = useState('')
  const [overrideTotal, setOverrideTotal] = useState<number | null>(null)
  const [hideTotal, setHideTotal]     = useState(false)
  const [customTotals, setCustomTotals] = useState<CustomTotalLine[]>([])
  const [formStages, setFormStages]   = useState<{ id: string; name: string }[]>([])
  const [loadingFormStages, setLoadingFormStages] = useState(false)
  const [convertValidation, setConvertValidation] = useState(false)
  const [includeGst, setIncludeGst]   = useState(false)
  const [hidePricing, setHidePricing] = useState(false)

  const [selectedIds, setSelectedIds]   = useState<Set<string>>(new Set())
  const [saving, setSaving]             = useState(false)
  const [deleting, setDeleting]         = useState(false)
  const [pdfGenerating, setPdfGenerating]   = useState(false)
  const [batchGenerating, setBatchGenerating] = useState(false)
  const [actionError, setActionError]   = useState<string | null>(null)

  // Conversion state
  const [conversions, setConversions]         = useState<ConversionMap>(initialConversions)
  // Optimistic overlay on top of `conversions` — shows the "Converted" badge
  // instantly while the action is in flight, and (since it's read from
  // `conversions` on every render) is immune to any Server Component refresh
  // that revalidatePath() triggers in the background: the overlay reverts to
  // whatever `conversions` holds once the transition settles, and we only
  // commit `conversions` for real after the action confirms success.
  const [optimisticConversions, addOptimisticConversion] = useOptimistic(
    conversions,
    (state: ConversionMap, entry: { quoteId: string; info: ConversionInfo }) => ({
      ...state,
      [entry.quoteId]: entry.info,
    })
  )
  const [convertingQuoteId, setConvertingQuoteId] = useState<string | null>(null)
  const [convertSiteId, setConvertSiteId]     = useState('')
  const [convertStageId, setConvertStageId]   = useState('')
  const [convertStages, setConvertStages]     = useState<{ id: string; name: string }[]>([])
  const [converting, startConvertTransition]  = useTransition()
  const [convertError, setConvertError]       = useState<string | null>(null)
  // Carry optional (below-the-total) sections into the extra job's pricing —
  // for when the client accepted some of the options.
  const [convertIncludeOptional, setConvertIncludeOptional] = useState(false)
  const [loadingStages, setLoadingStages]     = useState(false)

  // ── Save status, local draft & auto-save state ──────────────────────────────
  // `baseline` is the fingerprint of the form as last loaded or saved; the
  // form has unsaved changes whenever its fingerprint differs from it.

  const form = useMemo<QuoteFormState>(
    () => ({ siteId, stageId, reference, description, status, sections, notes, overrideTotal, hideTotal, customTotals }),
    [siteId, stageId, reference, description, status, sections, notes, overrideTotal, hideTotal, customTotals]
  )
  const fingerprint = useMemo(() => fingerprintQuote(form), [form])
  const [baseline, setBaseline]         = useState('')
  const dirty = view !== 'list' && fingerprint !== baseline
  const [saveStatus, setSaveStatus]     = useState<SaveStatus>({ kind: 'idle' })
  // A local draft found when the quote was opened, waiting for Restore / Discard.
  const [pendingDraft, setPendingDraft] = useState<QuoteDraft | null>(null)
  // Unsaved new-quote draft, offered on the list view.
  const [listDraft, setListDraft]       = useState<QuoteDraft | null>(null)
  // A save hit a newer deployment — auto-save stops until the page is reloaded.
  const [appUpdated, setAppUpdated]     = useState(false)
  // Quotes whose save was refused because someone else saved them first —
  // auto-save stays off for them until the page is reloaded.
  const [conflictIds, setConflictIds]   = useState<Set<string>>(new Set())
  // Each quote's quotes.updated_at as last loaded or saved, sent with every
  // save for save_quote's conflict check.
  const versions = useRef(new Map<string, string | null>())

  // Latest values for timers and async saves, which outlive the render
  // they were started from.
  const latest = useRef({ form, fingerprint, baseline, view, dirty, pendingDraft })
  useEffect(() => {
    latest.current = { form, fingerprint, baseline, view, dirty, pendingDraft }
  })

  // Saves run one at a time, each sending the version the previous one
  // returned — overlapping saves would fail save_quote's conflict check.
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve())
  function queueSave<T>(fn: () => Promise<T>): Promise<T> {
    const run = saveQueue.current.then(fn)
    saveQueue.current = run.catch(() => undefined)
    return run
  }

  // ── Navigation ─────────────────────────────────────────────────────────────

  function applyForm(f: QuoteFormState) {
    setSiteId(f.siteId); setStageId(f.stageId); setReference(f.reference); setDescription(f.description)
    setStatus(f.status); setSections(f.sections); setNotes(f.notes)
    setOverrideTotal(f.overrideTotal); setHideTotal(f.hideTotal); setCustomTotals(f.customTotals)
  }

  function setSavedBaseline(fp: string) {
    latest.current.baseline = fp
    setBaseline(fp)
  }

  // Opens the builder on `f` as the saved state, and offers any local draft
  // for this quote ('new' or its id) that differs from it.
  function loadForm(key: string, f: QuoteFormState) {
    applyForm(f)
    const fp = fingerprintQuote(f)
    setSavedBaseline(fp)
    setConvertValidation(false); setIncludeGst(false); setHidePricing(false)
    setActionError(null)
    setSaveStatus({ kind: 'idle' })
    const draft = readDraft(key)
    if (draft && fingerprintQuote(draft.form) !== fp) {
      setPendingDraft(draft)
    } else {
      if (draft) clearDraft(key)
      setPendingDraft(null)
    }
    setView(key)
  }

  function openNew() {
    setFormStages([])
    loadForm('new', {
      siteId: '', stageId: '', reference: '', description: '', status: 'draft',
      sections: withUids([{ name: '', orderIndex: 0, items: [{ description: 'Administration & Preliminary', qty: 1, unit: 'item', rate: 500, orderIndex: 0 }], overrideSubtotal: null }]),
      notes: '', overrideTotal: null, hideTotal: false, customTotals: [],
    })
    setPickerOpen(false)
  }

  // Copies a template's sections/items into a fresh quote — same shape as
  // openNew() otherwise. Templates carry no ids, so reindex() also doubles
  // as the "strip any stray ids" step (there are none, but it's the same
  // helper used everywhere else to normalize order_index after edits).
  function applyPreset(preset: QuotePreset) {
    setFormStages([])
    loadForm('new', {
      siteId: '', stageId: '', reference: '', description: '', status: 'draft',
      sections: preset.sections.length > 0
        ? withUids(reindex(preset.sections.map((s) => ({
            name: s.name,
            orderIndex: 0,
            items: s.items.length > 0 ? reindex(s.items.map((i) => ({ ...i, id: undefined, uid: undefined }))) : [emptyLine(0)],
            overrideSubtotal: null,
            excludeFromTotal: s.excludeFromTotal ?? false,
          }))))
        : [emptySection(0)],
      notes: '', overrideTotal: null, hideTotal: false, customTotals: [],
    })
    setPickerOpen(false)
  }

  function openEdit(q: QuoteRow) {
    // A save made since the page loaded (e.g. an auto-save that finished
    // after leaving the quote) has already recorded a newer version here.
    if (!versions.current.has(q.id)) versions.current.set(q.id, q.updatedAt)
    loadForm(q.id, {
      siteId: q.siteId ?? '',
      stageId: q.stageId ?? '',
      reference: q.reference,
      description: q.description,
      status: q.status,
      sections: q.sections.length > 0 ? withUids(q.sections) : [emptySection(0)],
      notes: q.notes,
      overrideTotal: q.overrideTotal ?? null,
      hideTotal: q.hideTotal ?? false,
      customTotals: q.customTotals ?? [],
    })
    if (q.siteId) {
      fetchFormStages(q.siteId)
    } else {
      setFormStages([])
    }
  }

  function closeBuilder() {
    setView('list'); setActionError(null)
    setPendingDraft(null)
    setSaveStatus({ kind: 'idle' })
    setListDraft(readDraft('new'))
  }

  // Back / Cancel: confirm first if anything is unsaved, and keep a draft.
  function requestClose() {
    if (dirty || saveStatus.kind === 'saving') {
      if (!confirm(LEAVE_MESSAGE)) return
      if (dirty && !pendingDraft && view !== 'list') writeDraft(view, form)
    }
    closeBuilder()
  }

  // ── Local draft: restore / discard ──────────────────────────────────────────

  function restoreDraft() {
    if (!pendingDraft) return
    const f = { ...pendingDraft.form, sections: withUids(pendingDraft.form.sections) }
    applyForm(f)
    setPendingDraft(null)
    if (f.siteId) fetchFormStages(f.siteId)
    else setFormStages([])
  }

  function discardDraft() {
    if (!pendingDraft || view === 'list') return
    if (!confirm(`Discard the unsaved changes from ${formatSavedTime(new Date(pendingDraft.savedAt))}? This can't be undone.`)) return
    clearDraft(view)
    setPendingDraft(null)
  }

  // List view: reopen the unsaved new quote straight into the builder.
  function resumeNewDraft() {
    const d = readDraft('new')
    if (!d) { setListDraft(null); return }
    openNew()
    applyForm({ ...d.form, sections: withUids(d.form.sections) })
    setPendingDraft(null)
    if (d.form.siteId) fetchFormStages(d.form.siteId)
  }

  function discardNewDraft() {
    if (!confirm("Discard the unsaved new quote? This can't be undone.")) return
    clearDraft('new')
    setListDraft(null)
  }

  // ── Section / line item helpers ─────────────────────────────────────────────

  // New sections go at the end of the included ones (just above the total
  // divider), keeping optional sections last.
  function addSection() {
    setSections((prev) => {
      const at = dividerIndex(prev)
      return reindex([...prev.slice(0, at), emptySection(0), ...prev.slice(at)])
    })
  }

  function removeSection(sectionIdx: number) {
    setSections((prev) => {
      if (prev.length <= 1) return prev
      // An empty section (all items dragged out) has nothing to lose — no prompt.
      if (prev[sectionIdx].items.length > 0 && !confirm('Remove this section and its line items?')) return prev
      return reindex(prev.filter((_, idx) => idx !== sectionIdx))
    })
  }

  function renameSection(sectionIdx: number, name: string) {
    setSections((prev) => prev.map((s, idx) => idx === sectionIdx ? { ...s, name } : s))
  }

  // Empty input clears the override (reverts to the calculated subtotal).
  function updateSectionOverride(sectionIdx: number, value: string) {
    const parsed = value === '' ? null : parseFloat(value)
    const overrideSubtotal = parsed === null || isNaN(parsed) ? null : parsed
    setSections((prev) => prev.map((s, idx) => idx === sectionIdx ? { ...s, overrideSubtotal } : s))
  }

  // ── Custom total lines ───────────────────────────────────────────────────────

  function addCustomTotal() {
    setCustomTotals((prev) => [...prev, { label: '', amount: 0 }])
  }

  function updateCustomTotal(idx: number, key: keyof CustomTotalLine, value: string) {
    setCustomTotals((prev) => prev.map((line, i) => {
      if (i !== idx) return line
      if (key === 'amount') return { ...line, amount: parseFloat(value) || 0 }
      return { ...line, label: value }
    }))
  }

  function removeCustomTotal(idx: number) {
    setCustomTotals((prev) => prev.filter((_, i) => i !== idx))
  }

  function addLine(sectionIdx: number) {
    setSections((prev) => prev.map((s, idx) =>
      idx === sectionIdx ? { ...s, items: reindex([...s.items, emptyLine(0)]) } : s
    ))
  }

  function removeLine(sectionIdx: number, itemIdx: number) {
    setSections((prev) => prev.map((s, idx) => {
      if (idx !== sectionIdx || s.items.length <= 1) return s
      return { ...s, items: reindex(s.items.filter((_, i) => i !== itemIdx)) }
    }))
  }

  // Reorder (drag-and-drop) — local state updates
  // instantly; the DB write only covers rows that already exist (quote
  // saved at least once, row has an id, and for a moved item its new
  // section has an id). New/unsaved quotes and sections/items added this
  // session stay local-only until the next "Save quote".
  function persistOrder(before: QuoteSection[], after: QuoteSection[]) {
    if (view === 'new') return
    setQuotes((prev) => prev.map((q) => (q.id === view ? { ...q, sections: after } : q)))

    const prevSections = new Map(before.filter((s) => s.id).map((s) => [s.id, s]))
    const sectionUpdates = after
      .filter((s) => {
        const prev = s.id ? prevSections.get(s.id) : undefined
        return s.id && (prev?.orderIndex !== s.orderIndex || !!prev?.excludeFromTotal !== !!s.excludeFromTotal)
      })
      .map((s) => ({ id: s.id!, orderIndex: s.orderIndex, excludeFromTotal: !!s.excludeFromTotal }))

    const prevItems = new Map<string, { orderIndex: number; sectionId?: string }>()
    for (const s of before) {
      for (const i of s.items) if (i.id) prevItems.set(i.id, { orderIndex: i.orderIndex, sectionId: s.id })
    }
    const itemUpdates = after.flatMap((s) => {
      if (!s.id) return []
      return s.items.flatMap((i) => {
        if (!i.id) return []
        const prev = prevItems.get(i.id)
        if (prev && prev.orderIndex === i.orderIndex && prev.sectionId === s.id) return []
        return [{ id: i.id, orderIndex: i.orderIndex, sectionId: prev?.sectionId !== s.id ? s.id : undefined }]
      })
    })

    if (sectionUpdates.length > 0) {
      reorderQuoteSections(sectionUpdates)
        .then((result) => { if (result?.error) setActionError(result.error) })
        .catch(() => setActionError('Failed to save the new section order.'))
    }
    if (itemUpdates.length > 0) {
      reorderQuoteLineItems(itemUpdates)
        .then((result) => { if (result?.error) setActionError(result.error) })
        .catch(() => setActionError('Failed to save the new item order.'))
    }
  }

  function updateLine<K extends keyof QuoteLineItem>(sectionIdx: number, itemIdx: number, key: K, value: QuoteLineItem[K]) {
    setSections((prev) => prev.map((s, idx) => {
      if (idx !== sectionIdx) return s
      return { ...s, items: s.items.map((item, i) => i === itemIdx ? { ...item, [key]: value } : item) }
    }))
  }

  // Adds to the last included section (above the total), falling back to
  // the last section when every section is optional.
  function addPreset(desc: string, rate: number) {
    setSections((prev) => {
      if (prev.length === 0) return prev
      const lastIdx = Math.max(dividerIndex(prev), 1) - 1
      return prev.map((s, idx) =>
        idx === lastIdx ? { ...s, items: reindex([...s.items, { description: desc, qty: 1, unit: 'hr', rate, orderIndex: 0, uid: newUid() }]) } : s
      )
    })
  }

  // ── Save ───────────────────────────────────────────────────────────────────

  // Sends one save. Never throws: every failure — an error returned by the
  // action, or the call itself failing (stale deployment, signed out,
  // offline) — comes back as a message to show.
  async function sendSave(snapshot: QuoteFormState, quoteId: string | null): Promise<SaveOutcome> {
    const fd = new FormData()
    if (quoteId) {
      fd.set('id', quoteId)
      fd.set('expected_updated_at', versions.current.get(quoteId) ?? '')
    }
    fd.set('site_id', snapshot.siteId)
    fd.set('stage_id', snapshot.stageId)
    fd.set('reference', snapshot.reference)
    fd.set('description', snapshot.description)
    fd.set('status', snapshot.status)
    fd.set('sections', JSON.stringify(snapshot.sections))
    fd.set('notes', snapshot.notes)
    fd.set('override_total', snapshot.overrideTotal != null ? String(snapshot.overrideTotal) : '')
    fd.set('hide_total', String(snapshot.hideTotal))
    fd.set('custom_totals', JSON.stringify(snapshot.customTotals))

    try {
      const result = await saveQuote(fd)
      if (!result || typeof result !== 'object') {
        return { ok: false, message: `Save failed: no response from the server. ${KEPT_NOTE}` }
      }
      if ('error' in result) {
        if (result.conflict) {
          return {
            ok: false,
            conflict: true,
            message: `Not saved: someone else saved this quote since you opened it. ${KEPT_NOTE} To keep your version: copy anything important, reload the page, reopen this quote, choose Restore changes, then save. To keep theirs: reload and choose Discard.`,
          }
        }
        return { ok: false, message: `Save failed: ${result.error} ${KEPT_NOTE}` }
      }
      versions.current.set(result.id, result.updatedAt)
      return { ok: true, id: result.id, sectionIds: result.sectionIds, updatedAt: result.updatedAt }
    } catch (err) {
      if (isStaleDeployError(err)) {
        announceAppUpdated()
        return {
          ok: false,
          stale: true,
          message: `Save failed: the app was updated (or you were signed out) since this page was opened. ${KEPT_NOTE} Copy anything important, reload the page, then reopen this quote and choose Restore.`,
        }
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { ok: false, message: `Save failed: no internet connection. ${KEPT_NOTE} Save again once you're back online.` }
      }
      const detail = err instanceof Error && err.message ? err.message : 'unknown error'
      return { ok: false, message: `Save failed: ${detail}. ${KEPT_NOTE}` }
    }
  }

  function resolveNames(snapshot: QuoteFormState) {
    return {
      siteName:  sites.find((s) => s.id === snapshot.siteId)?.name ?? null,
      stageName: formStages.find((s) => s.id === snapshot.stageId)?.name ?? null,
    }
  }

  // Puts a successful save into the quotes list, and returns a function that
  // swaps the saved DB ids into a sections list. Existing rows keep their
  // ids; rows new in this save get theirs here. Matched by uid so sections
  // added or moved while the save was running still line up (they get no id
  // until the next save). Drag-and-drop reorders need these ids.
  function recordSaved(
    snapshot: QuoteFormState,
    savedId: string,
    sectionIds: SavedQuoteIds,
    updatedAt: string,
    isNewQuote: boolean,
    names: { siteName: string | null; stageName: string | null },
  ): (list: QuoteSection[]) => QuoteSection[] {
    const sectionIdByUid = new Map<string, string>()
    const itemIdByUid = new Map<string, string>()
    snapshot.sections.forEach((s, sIdx) => {
      const saved = sectionIds[sIdx]
      if (!saved) return
      if (s.uid) sectionIdByUid.set(s.uid, saved.id)
      s.items.forEach((item, iIdx) => {
        if (item.uid && saved.itemIds[iIdx]) itemIdByUid.set(item.uid, saved.itemIds[iIdx])
      })
    })
    const withIds = (list: QuoteSection[]) => list.map((s) => ({
      ...s,
      id: s.uid ? sectionIdByUid.get(s.uid) : undefined,
      items: s.items.map((item) => ({ ...item, id: item.uid ? itemIdByUid.get(item.uid) : undefined })),
    }))

    const fields = {
      siteId: snapshot.siteId || null,
      siteName: names.siteName,
      stageId: snapshot.stageId || null,
      reference: snapshot.reference,
      description: snapshot.description,
      status: snapshot.status,
      sections: withIds(snapshot.sections),
      notes: snapshot.notes,
      overrideTotal: snapshot.overrideTotal,
      hideTotal: snapshot.hideTotal,
      customTotals: snapshot.customTotals,
      updatedAt,
    }
    if (isNewQuote) {
      setQuotes((prev) => [{ id: savedId, ...fields, stageName: names.stageName, createdAt: new Date().toISOString() }, ...prev])
    } else {
      setQuotes((prev) => prev.map((q) => q.id === savedId
        ? { ...q, ...fields, stageName: names.stageName ?? (q.stageId === fields.stageId ? q.stageName : null) }
        : q))
    }
    return withIds
  }

  // "Save quote" button.
  async function handleSave() {
    const quoteKey = view
    if (quoteKey === 'list') return
    const isNewQuote = quoteKey === 'new'
    setSaving(true)
    setActionError(null)

    // Waits for any auto-save already running, then saves the latest form.
    const { snapFp, outcome } = await queueSave(async () => {
      const snapshot = latest.current.form
      const snapFp = latest.current.fingerprint
      const names = resolveNames(snapshot)
      setSaveStatus({ kind: 'saving' })
      const outcome = await sendSave(snapshot, isNewQuote ? null : quoteKey)
      if (outcome.ok) {
        const withIds = recordSaved(snapshot, outcome.id, outcome.sectionIds, outcome.updatedAt, isNewQuote, names)
        setSections((cur) => withIds(cur))
      }
      return { snapFp, outcome }
    })
    setSaving(false)

    if (!outcome.ok) {
      writeDraft(quoteKey, latest.current.form)
      setSaveStatus({ kind: 'failed' })
      setActionError(outcome.message)
      if (outcome.stale) setAppUpdated(true)
      if (outcome.conflict && !isNewQuote) setConflictIds((prev) => new Set(prev).add(quoteKey))
      return
    }

    clearDraft(quoteKey)
    setSavedBaseline(snapFp)

    // Normal case: saved exactly what's on screen — back to the list.
    if (latest.current.fingerprint === snapFp) {
      closeBuilder()
      return
    }

    // Edited while the save was running: stay on the quote so those edits
    // aren't lost. A new quote now exists, so it carries on as that quote
    // and auto-save picks up the rest.
    setSaveStatus({ kind: 'saved', at: new Date() })
    if (isNewQuote) {
      latest.current.view = outcome.id
      setView(outcome.id)
    }
    writeDraft(outcome.id, latest.current.form)
  }

  // Background save of an existing quote, AUTO_SAVE_DELAY_MS after edits stop.
  async function autoSave() {
    const quoteId = latest.current.view
    if (quoteId === 'list' || quoteId === 'new') return
    await queueSave(async () => {
      const cur = latest.current
      if (cur.view !== quoteId || cur.pendingDraft || cur.fingerprint === cur.baseline) return
      const snapshot = cur.form
      const snapFp = cur.fingerprint
      const names = resolveNames(snapshot)
      setSaveStatus({ kind: 'saving' })
      const outcome = await sendSave(snapshot, quoteId)
      const stillOpen = latest.current.view === quoteId

      if (!outcome.ok) {
        if (stillOpen) {
          writeDraft(quoteId, latest.current.form)
          setSaveStatus({ kind: 'failed' })
          setActionError(outcome.message)
          if (outcome.stale) setAppUpdated(true)
        }
        if (outcome.conflict) setConflictIds((prev) => new Set(prev).add(quoteId))
        return
      }

      const withIds = recordSaved(snapshot, quoteId, outcome.sectionIds, outcome.updatedAt, false, names)
      // Draft now matches the server — drop it.
      const draft = readDraft(quoteId)
      if (draft && fingerprintQuote(draft.form) === snapFp) clearDraft(quoteId)
      if (stillOpen) {
        setSections((list) => withIds(list))
        setSavedBaseline(snapFp)
        if (latest.current.fingerprint === snapFp) clearDraft(quoteId)
        setSaveStatus({ kind: 'saved', at: new Date() })
        setActionError(null)
      }
    })
  }

  // Timers call the latest render's autoSave.
  const autoSaveRef = useRef(autoSave)
  useEffect(() => { autoSaveRef.current = autoSave })

  // Server auto-save: existing quotes, AUTO_SAVE_DELAY_MS after the last edit
  // (or AUTO_SAVE_RETRY_MS after a failure). Paused while a draft is waiting
  // for Restore / Discard, or once the app has been updated underneath us.
  useEffect(() => {
    if (!canEdit || view === 'list' || view === 'new' || !dirty || pendingDraft || appUpdated || saving) return
    if (conflictIds.has(view)) return
    const delay = saveStatus.kind === 'failed' ? AUTO_SAVE_RETRY_MS : AUTO_SAVE_DELAY_MS
    const timer = setTimeout(() => { void autoSaveRef.current() }, delay)
    return () => clearTimeout(timer)
  }, [canEdit, view, dirty, fingerprint, pendingDraft, appUpdated, saving, saveStatus, conflictIds])

  // Local draft: written DRAFT_DELAY_MS after the last edit. Not while an
  // older draft is waiting for Restore / Discard (it would overwrite it).
  useEffect(() => {
    if (view === 'list' || !dirty || pendingDraft) return
    const timer = setTimeout(() => writeDraft(view, latest.current.form), DRAFT_DELAY_MS)
    return () => clearTimeout(timer)
  }, [view, dirty, fingerprint, pendingDraft])

  // Write the draft immediately when the page is hidden or closed (iPad
  // app switch, tab close) and when leaving the Quotes page.
  useEffect(() => {
    function flushDraft() {
      const cur = latest.current
      if (cur.view !== 'list' && cur.dirty && !cur.pendingDraft) writeDraft(cur.view, cur.form)
    }
    window.addEventListener('pagehide', flushDraft)
    return () => {
      window.removeEventListener('pagehide', flushDraft)
      flushDraft()
    }
  }, [])

  // Offer an unsaved new quote on the list when the page first loads.
  useEffect(() => {
    const timer = setTimeout(() => setListDraft(readDraft('new')), 0)
    return () => clearTimeout(timer)
  }, [])

  useUnsavedChangesGuard(dirty || saving || saveStatus.kind === 'saving', LEAVE_MESSAGE)

  // ── Delete ─────────────────────────────────────────────────────────────────

  async function handleDelete() {
    if (view === 'new' || view === 'list') return
    if (!confirm('Delete this quote? This cannot be undone.')) return

    setDeleting(true)
    setActionError(null)

    const fd = new FormData()
    fd.set('id', view)

    // Let any auto-save in flight finish first, so it can't write sections
    // back into a quote that's being deleted.
    let result: Awaited<ReturnType<typeof deleteQuote>>
    try {
      result = await queueSave(() => deleteQuote(fd))
    } catch (err) {
      setDeleting(false)
      setActionError(`Delete failed: ${err instanceof Error && err.message ? err.message : 'unknown error'}. Please try again.`)
      return
    }
    setDeleting(false)

    if (result?.error) { setActionError(result.error); return }
    clearDraft(view)
    setSavedBaseline(latest.current.fingerprint)
    setQuotes((prev) => prev.filter((q) => q.id !== view))
    closeBuilder()
  }

  // ── Selection ──────────────────────────────────────────────────────────────

  function toggleSelection(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) { next.delete(id) } else { next.add(id) }
      return next
    })
  }

  // ── Form stage fetching ─────────────────────────────────────────────────────

  async function fetchFormStages(sid: string) {
    if (!sid) { setFormStages([]); return }
    setLoadingFormStages(true)
    const stages = await getStagesForSite(sid)
    setFormStages(stages)
    setLoadingFormStages(false)
  }

  function handleFormSiteChange(newSiteId: string) {
    setSiteId(newSiteId)
    setStageId('')
    setConvertValidation(false)
    fetchFormStages(newSiteId)
  }

  // ── Conversion ─────────────────────────────────────────────────────────────

  async function fetchStages(sid: string) {
    if (!sid) { setConvertStages([]); return }
    setLoadingStages(true)
    const stages = await getStagesForSite(sid)
    setConvertStages(stages)
    setLoadingStages(false)
  }

  async function openConvertModal(quoteId: string, quoteSiteId: string, quoteStageId: string) {
    setConvertingQuoteId(quoteId)
    setConvertSiteId(quoteSiteId)
    setConvertStageId(quoteStageId)
    setConvertError(null)
    setConvertIncludeOptional(false)
    fetchStages(quoteSiteId)
  }

  async function handleSiteChangeForConvert(newSiteId: string) {
    setConvertSiteId(newSiteId)
    setConvertStageId('')
    fetchStages(newSiteId)
  }

  function handleConvert() {
    if (!convertingQuoteId || !convertStageId || !convertSiteId) return
    const quoteId       = convertingQuoteId
    const targetStageId = convertStageId
    const targetSiteId  = convertSiteId
    const targetStageName = convertStages.find((s) => s.id === targetStageId)?.name ?? ''
    const includeOptional = convertIncludeOptional

    setConvertError(null)

    startConvertTransition(() => runSafely(async () => {
      // Shows the "Converted" badge immediately; reverts automatically if the
      // transition ends without a matching update to `conversions` (i.e. on error).
      addOptimisticConversion({
        quoteId,
        info: { extraJobId: '', stageName: targetStageName, siteId: targetSiteId, stageId: targetStageId },
      })

      let result: Awaited<ReturnType<typeof convertQuoteToExtraJob>>
      try {
        const fd = new FormData()
        fd.set('quote_id', quoteId)
        fd.set('stage_id', targetStageId)
        fd.set('site_id', targetSiteId)
        fd.set('include_optional', String(includeOptional))
        result = await convertQuoteToExtraJob(fd)
      } catch {
        setConvertError('Failed to convert quote. Please try again.')
        return
      }

      if ('error' in result) {
        setConvertError(result.error)
        return
      }

      setConversions((prev) => ({
        ...prev,
        [quoteId]: {
          extraJobId: result.extraJobId,
          stageName:  result.stageName,
          siteId:     result.siteId,
          stageId:    result.stageId,
        },
      }))
      setConvertingQuoteId(null)
    }, setConvertError))
  }

  function handleExportCombined() {
    const ordered = quotes.filter((q) => selectedIds.has(q.id))
    if (ordered.length === 0) return
    const dateStr = new Date().toLocaleDateString('en-AU', { day: '2-digit', month: 'short', year: 'numeric' })
      .replace(/ /g, '-')
    const filename = `Earthcare-Quotes-${dateStr}.pdf`
    const html = buildCombinedQuotesPdf(ordered, LOGO_DATA_URL)
    setBatchGenerating(true)
    downloadPDF(html, filename, setActionError, () => setBatchGenerating(false))
  }

  // ── PDF ────────────────────────────────────────────────────────────────────

  function handleDownloadPDF() {
    const resolvedSiteName = sites.find((s) => s.id === siteId)?.name ?? null
    const filename = slug(resolvedSiteName, reference || 'Quote', hidePricing ? 'Scope-of-Works' : null) + '.pdf'
    const html = buildQuoteHtml(resolvedSiteName, reference, description, sections, notes, LOGO_DATA_URL, includeGst, overrideTotal, hideTotal, customTotals, hidePricing)
    setPdfGenerating(true)
    downloadPDF(html, filename, setActionError, () => setPdfGenerating(false))
  }

  // ── Totals ─────────────────────────────────────────────────────────────────
  // calculatedGrandTotal ignores the grand-total override (but still reflects
  // any per-section overrides) — shown muted next to the effective total when
  // overridden, so the builder never hides what it would otherwise be.

  const calculatedGrandTotal = calcGrandTotal(sections)
  const grandTotal = calcGrandTotal(sections, overrideTotal)

  // ── Builder view ───────────────────────────────────────────────────────────

  if (view !== 'list') {
    const isNew = view === 'new'

    // Fixed row between included and optional sections — dragging a section
    // across it toggles excludeFromTotal (see SortableSections withDivider).
    const totalDividerIdx = dividerIndex(sections)
    const totalDivider = (
      <SortableTotalDivider className="flex items-center justify-between gap-3 flex-wrap rounded-lg border-2 border-border bg-surface-raised px-3 py-2.5">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-fg">
            Total (ex GST)
            {hideTotal && <span className="ml-2 text-xs font-normal text-fg-muted">hidden on PDF</span>}
          </p>
          <p className="text-xs text-fg-muted">Drag sections below this line to make them optional — they&apos;re listed on the PDF but not included in the total.</p>
        </div>
        <span className="flex items-baseline gap-2">
          <span className="text-sm font-semibold tabular-nums text-fg">{fmt(grandTotal)}</span>
          {overrideTotal != null && (
            <span className="text-xs text-fg-muted tabular-nums">(calc {fmt(calculatedGrandTotal)})</span>
          )}
        </span>
      </SortableTotalDivider>
    )

    return (
      <div className="space-y-5">

        {/* Header */}
        <div className="flex items-center gap-3 flex-wrap">
          <button
            type="button"
            onClick={requestClose}
            className="flex items-center gap-1 text-sm text-fg-muted hover:text-fg transition-colors"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5L8.25 12l7.5-7.5" />
            </svg>
            Quotes
          </button>
          <span className="text-fg-muted">/</span>
          <h1 className="text-xl font-semibold text-fg">{isNew ? 'New quote' : 'Edit quote'}</h1>
          <SaveStatusLabel status={saveStatus} dirty={dirty} isNew={isNew} draftPending={!!pendingDraft} />
          {!isNew && isAdmin && (
            <>
              <div className="flex-1" />
              <button
                type="button"
                onClick={handleDelete}
                disabled={deleting}
                className="text-sm text-red-500 hover:text-red-700 transition-colors disabled:opacity-60"
              >
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            </>
          )}
        </div>

        {pendingDraft && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 space-y-2 dark:border-amber-700 dark:bg-amber-950/40">
            <p className="text-sm font-medium text-amber-900 dark:text-amber-200">
              Unsaved changes from {formatSavedTime(new Date(pendingDraft.savedAt))} were found on this device.
            </p>
            <p className="text-sm text-amber-800 dark:text-amber-300">
              Restore them to carry on where you left off, or discard them to keep {isNew ? 'this new quote as it is' : 'the last saved version'}. Auto-save is paused until you choose.
            </p>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={restoreDraft}
                className="rounded-lg bg-amber-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-700 transition-colors"
              >
                Restore changes
              </button>
              <button
                type="button"
                onClick={discardDraft}
                className="text-sm text-amber-800 hover:text-amber-950 dark:text-amber-300 dark:hover:text-amber-100 transition-colors"
              >
                Discard
              </button>
            </div>
          </div>
        )}

        {/* Form card */}
        <div className="rounded-xl border border-border bg-surface p-5 space-y-5">

          {/* Site + Stage + Reference */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <label className={`text-xs font-semibold uppercase tracking-wide ${convertValidation && !siteId ? 'text-red-500' : 'text-fg-secondary'}`}>Site</label>
              <select
                value={siteId}
                onChange={(e) => handleFormSiteChange(e.target.value)}
                className={`w-full rounded-lg border bg-surface px-3 py-2 text-sm text-fg focus:outline-none ${
                  convertValidation && !siteId ? 'border-red-400 focus:border-red-500' : 'border-border focus:border-border'
                }`}
              >
                <option value="">— No site —</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <label className={`text-xs font-semibold uppercase tracking-wide ${convertValidation && !stageId ? 'text-red-500' : 'text-fg-secondary'}`}>Stage</label>
              <select
                value={stageId}
                onChange={(e) => { setStageId(e.target.value); setConvertValidation(false) }}
                disabled={!siteId || loadingFormStages}
                className={`w-full rounded-lg border bg-surface px-3 py-2 text-sm text-fg focus:outline-none disabled:opacity-50 ${
                  convertValidation && !stageId ? 'border-red-400 focus:border-red-500' : 'border-border focus:border-border'
                }`}
              >
                <option value="">
                  {!siteId ? '— Select site first —' : loadingFormStages ? 'Loading…' : formStages.length === 0 ? '— No stages —' : '— No stage —'}
                </option>
                {formStages.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-fg-secondary uppercase tracking-wide">Reference</label>
              <input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="e.g. Lot 104, TL#121, Vibe"
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus:border-border focus:outline-none"
              />
            </div>
          </div>
          {convertValidation && (!siteId || !stageId) && (
            <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
              Please select a site and stage before converting.
            </p>
          )}

          {/* Description */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-fg-secondary uppercase tracking-wide">Description</label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="e.g. Client extras — rear turf and edging"
              className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus:border-border focus:outline-none"
            />
          </div>

          {/* Sections */}
          <div className="space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <label className="text-xs font-semibold text-fg-secondary uppercase tracking-wide">Sections</label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => addPreset('Bobcat', BOBCAT_HOURLY_RATE)}
                  className="rounded-lg border border-border px-2.5 py-1 text-xs font-medium text-fg-muted hover:bg-surface-raised transition-colors"
                >
                  {`+ Bobcat $${BOBCAT_HOURLY_RATE}/hr`}
                </button>
                <button
                  type="button"
                  onClick={() => addPreset('Labour', LABOUR_HOURLY_RATE)}
                  className="rounded-lg border border-border px-2.5 py-1 text-xs font-medium text-fg-muted hover:bg-surface-raised transition-colors"
                >
                  {`+ Labour $${LABOUR_HOURLY_RATE}/hr`}
                </button>
              </div>
            </div>

            <SortableSections
              sections={sections}
              onChange={setSections}
              onDrop={persistOrder}
              sectionLabel={sectionLabel}
              itemLabel={(item) => item.description || 'Line item'}
              withDivider
            >
            {sections.map((section, sIdx) => {
              const sectionSubtotal = calcSectionSubtotal(section)
              // Optional sections always show their own subtotal; included
              // ones only when 2+ sections count toward the total.
              const showSubtotal = section.excludeFromTotal || totalDividerIdx >= 2
              return (
                <Fragment key={section.uid}>
                {sIdx === totalDividerIdx && totalDivider}
                <SortableSectionCard uid={section.uid} className="rounded-lg border border-border-subtle overflow-hidden">
                  {(sectionHandle) => (<>
                  {/* Section header — name only */}
                  <div className="flex items-center gap-2 bg-surface-raised px-3 py-2">
                    <DragHandle handle={sectionHandle} label="Drag to reorder section" />
                    {section.excludeFromTotal && (
                      <span className="shrink-0 rounded-full bg-surface px-2 py-0.5 text-xs font-medium text-fg-muted">Optional</span>
                    )}
                    <input
                      type="text"
                      value={section.name}
                      onChange={(e) => renameSection(sIdx, e.target.value)}
                      placeholder="Section name (optional)"
                      className="flex-1 rounded border border-border bg-surface px-2 py-1 text-sm font-medium text-fg placeholder:text-fg-muted focus:border-border focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => removeSection(sIdx)}
                      disabled={sections.length === 1}
                      className="shrink-0 text-fg-muted hover:text-red-500 disabled:opacity-40 disabled:hover:text-fg-muted transition-colors"
                    >
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>

                  <div className="p-3 space-y-2">
                    {section.items.length === 0 && (
                      <EmptySectionNotice onDelete={() => removeSection(sIdx)} />
                    )}
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm border-collapse">
                        <thead>
                          <tr className="border-b border-border">
                            <th className="pb-2 w-8"></th>
                            <th className="text-left text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 pr-3 min-w-[180px]">Description</th>
                            <th className="text-right text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 px-2 w-20">Qty</th>
                            <th className="text-left text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 px-2 w-20">Unit</th>
                            <th className="text-right text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 px-2 w-24">Rate</th>
                            <th className="text-right text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 px-2 w-28">Total</th>
                            <th className="pb-2"></th>
                          </tr>
                        </thead>
                        <tbody>
                          <SortableItems items={section.items}>
                          {section.items.map((item, i) => {
                            const lineTotal = (item.qty || 0) * (item.rate || 0)
                            return (
                              <SortableRow key={item.uid} uid={item.uid} className="border-b border-border-subtle">
                                {(itemHandle) => (<>
                                <td className="py-1.5 pr-1">
                                  <DragHandle handle={itemHandle} label="Drag to move line item" />
                                </td>
                                <td className="py-1.5 pr-3">
                                  <input
                                    type="text"
                                    value={item.description}
                                    onChange={(e) => updateLine(sIdx, i, 'description', e.target.value)}
                                    placeholder="Description"
                                    className="w-full rounded border border-border bg-surface px-2 py-1 text-sm text-fg placeholder:text-fg-muted focus:border-border focus:outline-none"
                                  />
                                </td>
                                <td className="py-1.5 px-2">
                                  <input
                                    type="number"
                                    value={item.qty}
                                    min={0}
                                    step="any"
                                    onChange={(e) => updateLine(sIdx, i, 'qty', parseFloat(e.target.value) || 0)}
                                    className="w-full rounded border border-border bg-surface px-2 py-1 text-sm text-fg text-right focus:border-border focus:outline-none"
                                  />
                                </td>
                                <td className="py-1.5 px-2">
                                  <input
                                    type="text"
                                    value={item.unit}
                                    onChange={(e) => updateLine(sIdx, i, 'unit', e.target.value)}
                                    placeholder="hr"
                                    className="w-full rounded border border-border bg-surface px-2 py-1 text-sm text-fg placeholder:text-fg-muted focus:border-border focus:outline-none"
                                  />
                                </td>
                                <td className="py-1.5 px-2">
                                  <input
                                    type="number"
                                    value={item.rate}
                                    min={0}
                                    step="any"
                                    onChange={(e) => updateLine(sIdx, i, 'rate', parseFloat(e.target.value) || 0)}
                                    className="w-full rounded border border-border bg-surface px-2 py-1 text-sm text-fg text-right focus:border-border focus:outline-none"
                                  />
                                </td>
                                <td className="py-1.5 px-2 text-right text-sm tabular-nums text-fg-secondary">
                                  {fmt(lineTotal)}
                                </td>
                                <td className="py-1.5 pl-2">
                                  <div className="flex items-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => removeLine(sIdx, i)}
                                      disabled={section.items.length === 1}
                                      className="text-fg-muted hover:text-red-500 disabled:hover:text-fg-muted transition-colors"
                                    >
                                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                                      </svg>
                                    </button>
                                  </div>
                                </td>
                                </>)}
                              </SortableRow>
                            )
                          })}
                          </SortableItems>
                        </tbody>
                      </table>
                    </div>

                    <div className="flex items-center justify-between gap-3 flex-wrap border-t border-border-subtle pt-2">
                      <label className="flex items-center gap-2 text-xs text-fg-muted">
                        Override subtotal
                        <input
                          type="number" step="any"
                          value={section.overrideSubtotal ?? ''}
                          onChange={(e) => updateSectionOverride(sIdx, e.target.value)}
                          placeholder="auto"
                          className="w-28 rounded border border-border bg-surface px-2 py-1 text-sm text-fg text-right tabular-nums placeholder:text-fg-muted focus:border-border focus:outline-none"
                        />
                      </label>
                      {(showSubtotal || section.overrideSubtotal != null) && (
                        <div className="flex items-center gap-2 text-sm">
                          <span className="text-fg-muted">Subtotal</span>
                          <span className="font-semibold tabular-nums text-fg-secondary">{fmt(sectionSubtotal)}</span>
                          {section.overrideSubtotal != null && (
                            <span className="text-xs text-fg-muted tabular-nums">(calc {fmt(calcItemsTotal(section.items))})</span>
                          )}
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => addLine(sIdx)}
                      className="flex items-center gap-1 text-sm font-medium text-accent-fg hover:text-green-900 transition-colors"
                    >
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                      </svg>
                      Add line
                    </button>
                  </div>
                  </>)}
                </SortableSectionCard>
                </Fragment>
              )
            })}
            {totalDividerIdx === sections.length && totalDivider}
            </SortableSections>

            <button
              type="button"
              onClick={addSection}
              className="flex items-center gap-1 text-sm font-medium text-accent-fg hover:text-green-900 transition-colors"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
              Add section
            </button>
          </div>

          {/* Notes */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-fg-secondary uppercase tracking-wide">Notes / Conditions</label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Quote valid for 30 days. Price subject to site access."
              rows={3}
              className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus:border-border focus:outline-none resize-none"
            />
          </div>

          {/* Custom total lines */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold text-fg-secondary uppercase tracking-wide">Custom total lines</label>
            </div>
            {customTotals.map((line, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <input
                  type="text"
                  value={line.label}
                  onChange={(e) => updateCustomTotal(idx, 'label', e.target.value)}
                  placeholder="e.g. Total with Option A (ex GST)"
                  className="flex-1 rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus:border-border focus:outline-none"
                />
                <input
                  type="number" step="any"
                  value={line.amount}
                  onChange={(e) => updateCustomTotal(idx, 'amount', e.target.value)}
                  className="w-32 rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg text-right tabular-nums focus:border-border focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => removeCustomTotal(idx)}
                  className="shrink-0 text-fg-muted hover:text-red-500 transition-colors"
                >
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={addCustomTotal}
              className="flex items-center gap-1 text-sm font-medium text-accent-fg hover:text-green-900 transition-colors"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
              Add total line
            </button>
          </div>

          {/* Totals */}
          <div className="flex justify-end border-t border-border-subtle pt-4">
            <div className="w-72 space-y-2 text-sm">
              <label className="flex items-center justify-end gap-2 text-xs text-fg-muted cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={hideTotal}
                  onChange={(e) => setHideTotal(e.target.checked)}
                  className="h-4 w-4 rounded border-border text-accent-fg focus:ring-green-600 cursor-pointer"
                />
                Hide total
              </label>
              {!hideTotal && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs text-fg-muted">Override total</label>
                    <input
                      type="number" step="any"
                      value={overrideTotal ?? ''}
                      onChange={(e) => {
                        const v = e.target.value
                        const parsed = v === '' ? null : parseFloat(v)
                        setOverrideTotal(parsed === null || isNaN(parsed) ? null : parsed)
                      }}
                      placeholder="auto"
                      className="w-28 rounded border border-border bg-surface px-2 py-1 text-sm text-fg text-right tabular-nums placeholder:text-fg-muted focus:border-border focus:outline-none"
                    />
                  </div>
                  <div className="flex items-center justify-between font-semibold text-fg">
                    <span>Total (ex GST)</span>
                    <span className="flex items-baseline gap-2">
                      <span className="tabular-nums">{fmt(grandTotal)}</span>
                      {overrideTotal != null && (
                        <span className="text-xs font-normal text-fg-muted tabular-nums">(calc {fmt(calculatedGrandTotal)})</span>
                      )}
                    </span>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Status toggle */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-fg-secondary uppercase tracking-wide">Status</label>
            <div className="flex gap-2">
              {(['draft', 'sent', 'accepted'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setStatus(s)}
                  className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                    status === s
                      ? s === 'accepted' ? 'bg-green-600 text-white'
                        : s === 'sent'   ? 'bg-blue-600 text-white'
                        :                  'bg-stone-700 text-white'
                      : 'bg-surface-raised text-fg-muted hover:bg-border'
                  }`}
                >
                  {statusLabel(s)}
                </button>
              ))}
            </div>
          </div>

          {actionError && (
            <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{actionError}</p>
          )}
        </div>

        {/* Conversion indicator (edit view) */}
        {!isNew && optimisticConversions[view] && (
          <a
            href={`/sites/${optimisticConversions[view].siteId}/stages/${optimisticConversions[view].stageId}`}
            className="flex items-center gap-2 rounded-xl border border-green-200 bg-accent-dim px-4 py-3 text-sm text-accent-fg hover:bg-accent-dim transition-colors"
          >
            <svg className="h-4 w-4 shrink-0 text-green-600" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <span>Converted to extra job &mdash; {optimisticConversions[view].stageName}</span>
            <svg className="h-3.5 w-3.5 shrink-0 ml-auto" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
            </svg>
          </a>
        )}

        {/* Action buttons */}
        <div className="flex items-center gap-3 flex-wrap">
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="rounded-lg bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-700 disabled:opacity-60 transition-colors"
          >
            {saving ? 'Saving…' : 'Save quote'}
          </button>
          <SaveStatusLabel status={saveStatus} dirty={dirty} isNew={isNew} draftPending={!!pendingDraft} />
          <button
            type="button"
            onClick={handleDownloadPDF}
            disabled={pdfGenerating}
            className="flex items-center gap-2 rounded-lg border border-border px-4 py-2 text-sm font-medium text-fg-secondary hover:bg-surface-raised disabled:opacity-60 transition-colors"
          >
            {pdfGenerating ? <Spinner /> : <PdfIcon />}
            {pdfGenerating ? 'Generating…' : 'Download PDF'}
          </button>
          <label className="flex items-center gap-1.5 text-sm text-fg-muted cursor-pointer select-none">
            <input
              type="checkbox"
              checked={hidePricing}
              onChange={(e) => setHidePricing(e.target.checked)}
              className="h-4 w-4 rounded border-border text-accent-fg focus:ring-green-600 cursor-pointer"
            />
            Hide pricing
          </label>
          <label className="flex items-center gap-1.5 text-sm text-fg-muted cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeGst}
              onChange={(e) => setIncludeGst(e.target.checked)}
              className="h-4 w-4 rounded border-border text-accent-fg focus:ring-green-600 cursor-pointer"
            />
            Include GST
          </label>
          {!isNew && status === 'accepted' && !optimisticConversions[view] && canEdit && (
            <button
              type="button"
              onClick={() => openConvertModal(view, siteId || '', stageId || '')}
              className="flex items-center gap-2 rounded-lg border border-green-200 bg-accent-dim px-4 py-2 text-sm font-medium text-accent-fg hover:bg-accent-dim transition-colors"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 7.5L7.5 3m0 0L12 7.5M7.5 3v13.5m13.5-3L16.5 18m0 0L12 13.5m4.5 4.5V4.5" />
              </svg>
              Convert to extra job
            </button>
          )}
          <button
            type="button"
            onClick={requestClose}
            className="text-sm text-fg-muted hover:text-fg-secondary transition-colors"
          >
            Cancel
          </button>
        </div>
      </div>
    )
  }

  // ── List view ──────────────────────────────────────────────────────────────

  const filtered = quotes
    .filter((q) => filter === 'all' || q.status === filter)
    .filter((q) => {
      if (siteFilter === 'all') return true
      if (siteFilter === 'unlinked') return !q.siteId
      return q.siteId === siteFilter
    })

  return (
    <div className="space-y-5">

      {/* Header */}
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold text-fg">Quotes</h1>
        {canEdit && (
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className="rounded-lg bg-green-700 px-3.5 py-2 text-sm font-medium text-white hover:bg-green-800 active:bg-green-900 transition-colors"
          >
            New quote
          </button>
        )}
      </div>

      {listDraft && canEdit && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 dark:border-amber-700 dark:bg-amber-950/40">
          <p className="flex-1 min-w-[12rem] text-sm text-amber-900 dark:text-amber-200">
            You have an unsaved new quote{listDraft.form.reference ? ` (${listDraft.form.reference})` : ''} from {formatSavedTime(new Date(listDraft.savedAt))} on this device.
          </p>
          <button
            type="button"
            onClick={resumeNewDraft}
            className="rounded-lg bg-amber-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-700 transition-colors"
          >
            Open it
          </button>
          <button
            type="button"
            onClick={discardNewDraft}
            className="text-sm text-amber-800 hover:text-amber-950 dark:text-amber-300 dark:hover:text-amber-100 transition-colors"
          >
            Discard
          </button>
        </div>
      )}

      {/* Site filter */}
      <div className="flex justify-start">
        <select
          value={siteFilter}
          onChange={(e) => handleSiteFilterChange(e.target.value)}
          className="rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg focus:border-border focus:outline-none"
        >
          <option value="all">All sites</option>
          <option value="unlinked">Unlinked</option>
          {sites.map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
      </div>

      {/* Table-not-found banner */}
      {!tableExists && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          The quotes table hasn&apos;t been created yet. Run the SQL migration to enable this feature.
        </div>
      )}

      {/* Filter tabs */}
      <div className="flex gap-1">
        {(['all', 'draft', 'sent', 'accepted'] as const).map((f) => {
          const count = f === 'all' ? quotes.length : quotes.filter((q) => q.status === f).length
          return (
            <button
              key={f}
              type="button"
              onClick={() => setFilter(f)}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                filter === f
                  ? f === 'all' ? 'bg-stone-900 text-white' : 'bg-green-700 text-white'
                  : 'text-fg-muted hover:bg-surface-raised'
              }`}
            >
              {f === 'all' ? 'All' : statusLabel(f)}
              <span className={`ml-1.5 text-xs ${filter === f ? 'text-fg-muted' : 'text-fg-muted'}`}>
                {count}
              </span>
            </button>
          )
        })}
      </div>

      {/* Quote list */}
      {filtered.length === 0 ? (
        <div className="rounded-xl border border-border bg-surface px-4 py-16 text-center">
          <p className="text-sm font-medium text-fg-muted">No quotes{filter !== 'all' ? ` with status "${statusLabel(filter)}"` : ''}</p>
          {canEdit && filter === 'all' && (
            <p className="mt-1 text-sm text-fg-muted">
              Click <span className="font-medium">New quote</span> to get started.
            </p>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-border bg-surface overflow-hidden divide-y divide-border-subtle">
          {filtered.map((q) => {
            const rowSubtotal = calcGrandTotal(q.sections, q.overrideTotal)
            const date = new Date(q.createdAt).toLocaleDateString('en-AU', {
              day: 'numeric', month: 'short', year: 'numeric',
            })
            const selected = selectedIds.has(q.id)
            const conv = optimisticConversions[q.id]
            return (
              <div
                key={q.id}
                className={`px-5 py-4 transition-colors ${selected ? 'bg-accent-dim' : 'hover:bg-surface-raised'}`}
              >
                <div className="flex items-center gap-3">
                  <input
                    type="checkbox"
                    checked={selected}
                    onChange={() => toggleSelection(q.id)}
                    className="h-4 w-4 rounded border-border text-accent-fg focus:ring-green-600 cursor-pointer shrink-0"
                  />
                  <button
                    type="button"
                    onClick={() => openEdit(q)}
                    className="flex flex-1 items-center gap-4 text-left min-w-0"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        {q.reference && (
                          <span className="font-semibold text-fg text-sm">{q.reference}</span>
                        )}
                        {q.siteName && (
                          <span className="text-xs text-fg-muted">{q.siteName}</span>
                        )}
                        {!q.reference && !q.siteName && (
                          <span className="text-sm text-fg-muted italic">Untitled</span>
                        )}
                      </div>
                      {q.description && (
                        <p className="text-sm text-fg-muted mt-0.5 truncate">{q.description}</p>
                      )}
                    </div>
                    <span className="text-xs text-fg-muted shrink-0 hidden sm:block">{date}</span>
                    <span className="text-sm tabular-nums font-semibold text-fg shrink-0">{fmt(rowSubtotal)}</span>
                    <span className={`rounded-full px-2.5 py-1 text-xs font-medium shrink-0 ${statusClass(q.status)}`}>
                      {statusLabel(q.status)}
                    </span>
                  </button>
                </div>
                {conv && (
                  <a
                    href={`/sites/${conv.siteId}/stages/${conv.stageId}`}
                    className="ml-10 mt-1 inline-flex items-center gap-1.5 rounded-full bg-accent-dim border border-green-200 px-2.5 py-0.5 text-xs font-medium text-accent-fg hover:bg-accent-dim transition-colors"
                  >
                    <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    Converted to extra job &mdash; {conv.stageName}
                    <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
                    </svg>
                  </a>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* Sticky action bar — appears when quotes are selected */}
      {selectedIds.size > 0 && (
        <div className="sticky top-14 md:top-0 z-10 flex items-center justify-between gap-3 rounded-xl border border-border bg-accent-dim px-4 py-2.5">
          <span className="text-sm font-medium text-accent-fg">
            {selectedIds.size} quote{selectedIds.size !== 1 ? 's' : ''} selected
          </span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleExportCombined}
              disabled={batchGenerating}
              className="flex items-center gap-1.5 rounded-lg bg-green-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-800 disabled:opacity-60 transition-colors"
            >
              {batchGenerating ? <Spinner /> : <PdfIcon />}
              {batchGenerating ? 'Generating…' : 'Export combined PDF'}
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-xs text-accent-fg hover:text-green-900 transition-colors"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {actionError && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{actionError}</p>
      )}

      {/* New quote — template picker */}
      {pickerOpen && (
        <Modal
          title="New quote"
          width="md"
          onClose={() => setPickerOpen(false)}
          footer={
            <button
              type="button"
              onClick={() => setPickerOpen(false)}
              className="py-1 text-sm text-fg-muted hover:text-fg-secondary transition-colors"
            >
              Cancel
            </button>
          }
        >
          <div className="space-y-3">
            <p className="text-sm text-fg-muted">Start from a template or begin with a blank quote.</p>
            <div className="space-y-2">
              <button
                type="button"
                onClick={openNew}
                className="w-full text-left rounded-lg border border-border px-3.5 py-2.5 hover:bg-surface-raised transition-colors"
              >
                <span className="text-sm font-medium text-fg">Start blank</span>
              </button>
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => applyPreset(p)}
                  className="w-full text-left rounded-lg border border-border px-3.5 py-2.5 hover:bg-surface-raised transition-colors"
                >
                  <span className="text-sm font-medium text-fg">{p.name}</span>
                  {p.description && <p className="text-xs text-fg-muted mt-0.5">{p.description}</p>}
                </button>
              ))}
            </div>
          </div>
        </Modal>
      )}

      {/* Conversion modal */}
      {convertingQuoteId && (
        <Modal
          title="Convert to extra job"
          width="md"
          onClose={() => { setConvertingQuoteId(null); setConvertError(null) }}
          footer={
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleConvert}
                disabled={converting || !convertStageId}
                className="rounded-lg bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-700 disabled:opacity-60 transition-colors"
              >
                {converting ? 'Converting…' : 'Convert'}
              </button>
              <button
                type="button"
                onClick={() => { setConvertingQuoteId(null); setConvertError(null) }}
                className="text-sm text-fg-muted hover:text-fg-secondary transition-colors"
              >
                Cancel
              </button>
            </div>
          }
        >
          <div className="space-y-4">
            <p className="text-sm text-fg-muted">
              This will create a new extra job on the selected stage with the quote&apos;s line items copied as pricing estimates.
            </p>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-fg-secondary uppercase tracking-wide">Site</label>
              <select
                value={convertSiteId}
                onChange={(e) => handleSiteChangeForConvert(e.target.value)}
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg focus:border-border focus:outline-none"
              >
                <option value="">— Select site —</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-fg-secondary uppercase tracking-wide">Stage</label>
              <select
                value={convertStageId}
                onChange={(e) => setConvertStageId(e.target.value)}
                disabled={!convertSiteId || loadingStages}
                className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg focus:border-border focus:outline-none disabled:opacity-50"
              >
                <option value="">
                  {!convertSiteId ? '— Select a site first —' : loadingStages ? 'Loading stages…' : convertStages.length === 0 ? '— No stages found —' : '— Select stage —'}
                </option>
                {convertStages.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>

            {/* Only offered when the saved quote actually has optional sections. */}
            {quotes.find((q) => q.id === convertingQuoteId)?.sections.some((s) => s.excludeFromTotal) && (
              <label className="flex items-start gap-2 text-sm text-fg-secondary cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={convertIncludeOptional}
                  onChange={(e) => setConvertIncludeOptional(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-border text-accent-fg focus:ring-green-600 cursor-pointer"
                />
                <span>
                  Include optional sections
                  <span className="block text-xs text-fg-muted">Tick if the client accepted the optional items — they&apos;ll be added to the extra job&apos;s pricing.</span>
                </span>
              </label>
            )}

            {convertError && (
              <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{convertError}</p>
            )}
          </div>
        </Modal>
      )}
    </div>
  )
}

function PdfIcon() {
  return (
    <svg className="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
    </svg>
  )
}

function Spinner() {
  return (
    <svg className="h-4 w-4 shrink-0 animate-spin" fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
    </svg>
  )
}
