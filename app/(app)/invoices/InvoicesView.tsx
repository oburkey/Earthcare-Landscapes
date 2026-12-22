'use client'

import { saveBlob } from '@/lib/saveFile'
import { Fragment, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useSyncedFlagMap } from '@/lib/useSyncedState'
import { UNAPPROVE_FIRST, UNAPPROVE_FIRST_EXTRA_JOB } from '@/lib/lotReview'
import { sectionGroups } from '@/lib/extraJobLines'
import {
  toggleInvoiced, togglePendingReview, toggleApprovedForInvoicing,
  toggleExtraJobComplete, toggleExtraJobPendingReview, toggleExtraJobApprovedForInvoicing, toggleExtraJobInvoiced,
  getClaimExtraJobData,
} from './actions'
import { getExtraJobsPricing } from '@/app/(app)/sites/[siteId]/stages/[stageId]/extra-jobs/[extraJobId]/pricing-actions'
import { LOGO_DATA_URL } from '@/lib/pdfAssets'
import { generateExtraJobPdfBlob, extraJobPdfFilename, downloadBlob, canProduceClaimSheet } from './pdfClient'
import { lotInvoiceTotal, billedClientExtras } from '@/lib/lotTotals'
import ProgressClaimsSection from './ProgressClaimsSection'
import type { ProgressClaimRow } from './ProgressClaimsSection'
import FinanceNotesField from './FinanceNotesField'

// Re-export so page.tsx can import from a single place
export type { ProgressClaimRow }

// ── Types ─────────────────────────────────────────────────────────────────────

export type LotLineItem = {
  name: string
  quantity: number
  unit: string
  rate: number
  total: number
}

export type LotSection = {
  id: string
  name: string
  isClientExtra: boolean
  orderIndex: number
  items: LotLineItem[]
  subtotal: number
}

export type LotRow = {
  id: string
  lotNumber: string
  homeDesign: string | null
  buildComplete: boolean
  invoiced: boolean
  pendingReview: boolean
  approvedForInvoicing: boolean
  standardAmount: number
  clientExtrasAmount: number
  estimateTotal: number | null
  sections: LotSection[]
  showClientExtras: boolean
  contractPrice: number | null
  // True when the lot has a Final quant sheet. Without one, standardAmount /
  // clientExtrasAmount / sections are empty — the Estimate is never used as
  // a stand-in (it has its own estimateTotal column).
  hasFinal: boolean
}

// A lot's real (non-estimate) total — see lib/lotTotals.ts. Contract-priced
// lots are the contract price only; with neither a contract price nor a Final
// it's null and callers show the Estimate as "(est.)".
function confirmedTotal(lot: LotRow): number | null {
  return lotInvoiceTotal(lot)
}

// Estimate shown in place of a total when the lot has no confirmed total.
function estimateFallbackTotal(lot: LotRow): number | null {
  return confirmedTotal(lot) == null ? lot.estimateTotal : null
}

export type ExtraJobRow = {
  id: string
  title: string
  status: string
  total: number
  quotedAmount: number | null
  approvedByName: string | null
  financeNotes: string | null
  pendingReview: boolean
  approvedForInvoicing: boolean
  invoiced: boolean
}

export type StageData = {
  id: string
  name: string
  lots: LotRow[]
  extraJobs: ExtraJobRow[]
  isContractPricing: boolean
  progressClaims: ProgressClaimRow[]
  totalContractValue: number
}

export type SiteData = {
  id: string
  name: string
  clientContact: string | null
  stages: StageData[]
}

// ── Formatting helpers ────────────────────────────────────────────────────────

function fmt(n: number): string {
  return '$' + n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function fmtQty(n: number): string {
  return parseFloat(n.toFixed(3)).toString()
}


function slug(...parts: (string | number | null | undefined)[]): string {
  return parts
    .filter((p) => p != null && p !== '')
    .map((p) => String(p).trim().replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, ''))
    .join('-')
}

// ── PDF: Claim sheet styles + body builder ────────────────────────────────────

// All selectors are scoped to .html2pdf__container — the class html2pdf puts on its
// own rendering container — so styles never leak to the live page.
const CLAIM_STYLES = `
<style>
.html2pdf__container * { box-sizing: border-box; margin: 0; padding: 0; }
.html2pdf__container { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #111; background: white; }
.html2pdf__container .invoice-page { padding: 38px 32px 48px; }
.html2pdf__container .page-break { page-break-before: always; break-before: page; }
.html2pdf__container .hdr { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 26px; padding-bottom: 14px; border-bottom: 2px solid #111; }
.html2pdf__container .hdr-left h1 { font-size: 14px; font-weight: bold; margin-bottom: 3px; }
.html2pdf__container .hdr-left .lbl { font-size: 11px; font-weight: bold; color: #222; margin: 3px 0; }
.html2pdf__container .hdr-left .sub { font-size: 10px; color: #555; margin-top: 2px; }
.html2pdf__container .hdr-right img { max-width: 130px; max-height: 55px; object-fit: contain; display: block; }
.html2pdf__container .meta { display: flex; flex-wrap: wrap; gap: 16px; margin-bottom: 14px; font-size: 10px; color: #555; }
.html2pdf__container .meta strong { color: #111; }
.html2pdf__container table { width: 100%; border-collapse: collapse; }
.html2pdf__container thead th { font-size: 9px; text-transform: uppercase; letter-spacing: 0.05em; color: #555; padding: 8px; border-bottom: 2px solid #bbb; text-align: left; white-space: nowrap; }
.html2pdf__container thead th.r { text-align: right; }
.html2pdf__container td { padding: 7px 8px; border-bottom: 1px solid #eee; vertical-align: top; }
.html2pdf__container td.code { color: #888; white-space: nowrap; font-size: 10px; }
.html2pdf__container td.r    { text-align: right; white-space: nowrap; }
.html2pdf__container td.u    { color: #666; white-space: nowrap; }
.html2pdf__container tr.sec td { background: #e3e3e3; font-weight: bold; font-size: 11px; text-transform: uppercase; letter-spacing: 0.03em; padding: 10px 8px 8px; border-top: 1px solid #bbb; border-bottom: 1px solid #bbb; }
.html2pdf__container tr.sec:first-child td { border-top: none; }
.html2pdf__container tr.secsub td { font-size: 10px; font-weight: 600; color: #777; padding-top: 5px; padding-bottom: 9px; border-bottom: 1px solid #eee; }
.html2pdf__container tr.sub td { background: #f9f9f9; font-weight: 600; padding-top: 8px; padding-bottom: 8px; border-top: 1px solid #ddd; border-bottom: 2px solid #ccc; }
.html2pdf__container tr.grand td { background: #f0f0f0; font-weight: bold; font-size: 12px; border-top: 3px solid #999; padding: 11px 8px; }
.html2pdf__container .note { margin-top: 20px; font-size: 9px; color: #999; }
</style>`

function claimSheetBody(
  site: SiteData,
  stageName: string,
  lot: LotRow,
  invoiced: boolean,
  logoSrc: string,
  hidePricing: boolean = false
): string {
  const date = new Date().toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' })

  // Contract-priced lots: the contract price is the whole amount — client
  // extras are never added on top (lib/lotTotals.ts).
  const grand = lotInvoiceTotal(lot) ?? 0

  // When hidePricing, a client-extras section with no actual line items
  // (e.g. a template section the lot never used) is dropped entirely rather
  // than showing an empty header with nothing under it. On a priced sheet for
  // a contract lot the extras aren't billed, so they're left off entirely.
  const extras = lot.showClientExtras && (hidePricing || lot.contractPrice == null)
    ? lot.sections.filter((s) => s.isClientExtra && (!hidePricing || s.items.length > 0))
    : []
  let secIdx = 0
  function sectionItemRows(section: LotSection): string {
    secIdx++
    const prefix = section.isClientExtra ? 'E' : String(secIdx)
    const items = section.items.map((item, i) => hidePricing ? `
      <tr>
        <td class="code">${prefix}.${i + 1}</td>
        <td>${item.name}</td>
        <td class="r">${fmtQty(item.quantity)}</td>
        <td class="u">${item.unit}</td>
      </tr>` : `
      <tr>
        <td class="code">${prefix}.${i + 1}</td>
        <td>${item.name}</td>
        <td class="r">${fmtQty(item.quantity)}</td>
        <td class="u">${item.unit}</td>
        <td class="r">${item.rate > 0 ? fmt(item.rate) : '—'}</td>
        <td class="r">${item.rate > 0 ? fmt(item.total) : '—'}</td>
      </tr>`).join('')
    const sectionSubtotal = (!hidePricing && items)
      ? `<tr class="secsub"><td colspan="5">Subtotal</td><td class="r">${fmt(section.subtotal)}</td></tr>`
      : ''
    return `
      <tr class="sec"><td colspan="${hidePricing ? 4 : 6}">${section.name}</td></tr>
      ${items}
      ${sectionSubtotal}`
  }

  // A contract price replaces the Final's standard sections on the priced
  // sheet. The priceless sheet has no price to show, so it lists the Final's
  // sections instead — otherwise it would be just a bare "Contract Price" row.
  // With no Final behind it, the Contract Price row is all there is to show.
  const standardSections = lot.sections.filter((s) => !s.isClientExtra)
  const useContractRow = lot.contractPrice != null && !(hidePricing && standardSections.length > 0)
  let standardRows: string
  let providenceSubtotal: string
  if (useContractRow && lot.contractPrice != null) {
    standardRows = hidePricing ? `
      <tr>
        <td class="code">1</td>
        <td>Contract Price</td>
        <td class="r">1</td>
        <td class="u">Lot</td>
      </tr>` : `
      <tr>
        <td class="code">1</td>
        <td>Contract Price</td>
        <td class="r">1</td>
        <td class="u">Lot</td>
        <td class="r">${fmt(lot.contractPrice)}</td>
        <td class="r">${fmt(lot.contractPrice)}</td>
      </tr>`
    providenceSubtotal = ''
  } else {
    standardRows = standardSections.map(sectionItemRows).join('')
    providenceSubtotal = (!hidePricing && standardSections.length > 0) ? `
      <tr class="sub">
        <td colspan="5">Providence Works Subtotal</td>
        <td class="r">${fmt(lot.standardAmount)}</td>
      </tr>` : ''
  }

  const extrasRows = extras.map(sectionItemRows).join('')
  const extrasSubtotal = (!hidePricing && extras.length > 0) ? `
    <tr class="sub">
      <td colspan="5">Client Extras Subtotal</td>
      <td class="r">${fmt(lot.clientExtrasAmount)}</td>
    </tr>` : ''

  const grandRow = hidePricing ? '' : `
    <tr class="grand">
      <td colspan="5">Grand Total (ex GST)</td>
      <td class="r">${fmt(grand)}</td>
    </tr>`

  const tableContent = `${standardRows}${providenceSubtotal}${extrasRows}${extrasSubtotal}${grandRow}`

  return `
<div class="invoice-page">
  <div class="hdr">
    <div class="hdr-left">
      <h1>${site.name} — Lot ${lot.lotNumber}</h1>
      <div class="lbl">${hidePricing ? 'Final Quant Sheet' : lot.contractPrice != null ? 'Contract Price' : 'Final Price — ACTUAL'}</div>
      ${site.clientContact ? `<div class="sub">Developer: ${site.clientContact}</div>` : ''}
      <div class="sub">Stage: ${stageName}</div>
      ${lot.homeDesign ? `<div class="sub">Home design: ${lot.homeDesign}</div>` : ''}
      <div class="sub">${date}</div>
    </div>
    <div class="hdr-right">
      ${logoSrc ? `<img src="${logoSrc}" alt="Earthcare Landscapes" style="max-width:130px;max-height:55px;object-fit:contain;display:block;" />` : ''}
    </div>
  </div>
  <table>
    <thead>
      <tr>
        <th>Code</th><th>Description</th>
        <th class="r">Qty</th><th>Unit</th>
        ${hidePricing ? '' : '<th class="r">Rate</th><th class="r">Total (ex GST)</th>'}
      </tr>
    </thead>
    <tbody>
      ${tableContent}
    </tbody>
  </table>
  <div class="note">All amounts are exclusive of GST. GST of 10% applies.</div>
</div>`
}

// ── PDF: Stage summary styles + body builder ──────────────────────────────────

const SUMMARY_STYLES = `
<style>
.html2pdf__container * { box-sizing: border-box; margin: 0; padding: 0; }
.html2pdf__container { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #111; background: white; }
.html2pdf__container .summary-page { padding: 24px 28px; }
.html2pdf__container .hdr { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 18px; padding-bottom: 12px; border-bottom: 2px solid #111; }
.html2pdf__container .hdr-left h1 { font-size: 16px; font-weight: bold; }
.html2pdf__container .hdr-left h2 { font-size: 13px; color: #444; margin-top: 3px; }
.html2pdf__container .hdr-left .dt { font-size: 10px; color: #888; margin-top: 5px; }
.html2pdf__container .hdr-right img { max-width: 130px; max-height: 55px; object-fit: contain; display: block; }
.html2pdf__container table { width: 100%; border-collapse: collapse; }
.html2pdf__container th { font-size: 9px; text-transform: uppercase; letter-spacing: 0.05em; color: #555; border-bottom: 1px solid #bbb; padding: 5px 8px; text-align: left; white-space: nowrap; }
.html2pdf__container td { padding: 5px 8px; border-bottom: 1px solid #eee; }
.html2pdf__container tr.tot td { border-top: 2px solid #aaa; border-bottom: none; background: #f7f7f7; font-weight: bold; }
.html2pdf__container .r { text-align: right; }
.html2pdf__container .c { text-align: center; }
</style>`

function stageSummaryBody(
  site: SiteData,
  stage: StageData,
  invoicedMap: Record<string, boolean>,
  logoSrc: string
): string {
  const date     = new Date().toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' })
  const hasAnyFinalStd = stage.lots.some((l) => l.hasFinal && l.contractPrice == null)
  const totStd   = stage.lots.reduce((s, l) => s + (l.contractPrice != null ? 0 : l.standardAmount), 0)
  const totExtra = stage.lots.reduce((s, l) => s + billedClientExtras(l), 0)
  const totAmt   = stage.lots.reduce((s, l) => s + (confirmedTotal(l) ?? 0), 0)
  const totEst   = stage.lots.reduce((s, l) => s + (estimateFallbackTotal(l) ?? 0), 0)
  const estCell  = (amount: number) => `<span style="color:#888;font-weight:normal">${fmt(amount)} (est.)</span>`

  const rows = stage.lots.map((lot) => {
    const inv       = invoicedMap[lot.id] ?? lot.invoiced
    const confirmed = confirmedTotal(lot)
    const est       = estimateFallbackTotal(lot)
    const totalCell = confirmed != null ? fmt(confirmed) : est != null ? estCell(est) : '—'
    return `<tr>
      <td>Lot ${lot.lotNumber}${lot.contractPrice != null ? ' <span style="color:#7c3aed;font-size:9px;font-weight:600">CONTRACT</span>' : ''}</td>
      <td class="c">${lot.buildComplete ? '✓' : '—'}</td>
      <td class="r">${lot.contractPrice != null || !lot.hasFinal ? '—' : fmt(lot.standardAmount)}</td>
      <td class="r">${billedClientExtras(lot) > 0 ? fmt(billedClientExtras(lot)) : '—'}</td>
      <td class="r" style="font-weight:600">${totalCell}</td>
      <td class="c">${inv ? '✓' : ''}</td>
    </tr>`
  }).join('')

  return `
<div class="summary-page">
  <div class="hdr">
    <div class="hdr-left">
      <h1>${site.name}</h1>
      <h2>${stage.name} — Stage Summary</h2>
      <div class="dt">${date}</div>
    </div>
    <div class="hdr-right">
      ${logoSrc ? `<img src="${logoSrc}" alt="Earthcare Landscapes" style="max-width:130px;max-height:55px;object-fit:contain;display:block;" />` : ''}
    </div>
  </div>
  <table>
    <thead>
      <tr>
        <th>Lot</th>
        <th class="c">Build Complete</th>
        <th class="r">Final Amount</th>
        <th class="r">Client Extras</th>
        <th class="r">Total (ex GST)</th>
        <th class="c">Invoiced</th>
      </tr>
    </thead>
    <tbody>
      ${rows}
      <tr class="tot">
        <td colspan="2">Stage Total</td>
        <td class="r">${hasAnyFinalStd ? fmt(totStd) : '—'}</td>
        <td class="r">${totExtra > 0 ? fmt(totExtra) : '—'}</td>
        <td class="r">${fmt(totAmt)}${totEst > 0 ? `<br>+ ${estCell(totEst)}` : ''}</td>
        <td></td>
      </tr>
    </tbody>
  </table>
</div>`
}

// ── Extras claim PDF ──────────────────────────────────────────────────────────

const EXTRAS_STYLES = `
<style>
.html2pdf__container * { box-sizing: border-box; margin: 0; padding: 0; }
.html2pdf__container { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #111; background: white; }
.html2pdf__container .pdf-page { padding: 38px 32px 48px; }
.html2pdf__container .hdr { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 26px; padding-bottom: 14px; border-bottom: 2px solid #111; }
.html2pdf__container .hdr-left h1 { font-size: 15px; font-weight: bold; margin-bottom: 3px; }
.html2pdf__container .hdr-left .sub { font-size: 10px; color: #555; margin-top: 3px; }
.html2pdf__container .hdr-right img { max-width: 130px; max-height: 55px; object-fit: contain; display: block; }
.html2pdf__container .job-title { font-size: 12px; font-weight: bold; margin: 22px 0 8px; padding-bottom: 6px; border-bottom: 1px solid #ccc; }
.html2pdf__container table { width: 100%; border-collapse: collapse; }
.html2pdf__container thead th { font-size: 9px; text-transform: uppercase; letter-spacing: 0.05em; color: #555; padding: 7px 8px; border-bottom: 1px solid #bbb; text-align: left; }
.html2pdf__container thead th.r { text-align: right; }
.html2pdf__container td { padding: 7px 8px; border-bottom: 1px solid #eee; }
.html2pdf__container td.r { text-align: right; white-space: nowrap; }
.html2pdf__container td.code { color: #888; font-size: 10px; white-space: nowrap; }
.html2pdf__container tr.sec td { background: #e3e3e3; font-weight: bold; font-size: 10px; text-transform: uppercase; letter-spacing: 0.03em; padding: 8px 8px 6px; border-bottom: 1px solid #bbb; }
.html2pdf__container tr.secsub td { font-size: 10px; font-weight: 600; color: #777; padding-top: 5px; padding-bottom: 9px; }
.html2pdf__container tr.subtotal td { font-weight: 600; border-top: 1px solid #ddd; border-bottom: 2px solid #ccc; background: #fafafa; padding-top: 8px; padding-bottom: 8px; }
.html2pdf__container tr.grand-total td { font-weight: bold; font-size: 12px; border-top: 3px solid #999; background: #f0f0f0; padding: 11px 8px; }
.html2pdf__container .note { margin-top: 20px; font-size: 9px; color: #999; }
</style>`

function buildExtrasHtml(
  jobs: Awaited<ReturnType<typeof getExtraJobsPricing>>,
  headerTitle: string,
): string {
  const date = new Date().toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' })
  let grandTotal = 0

  const jobSections = jobs.map((job, jobIdx) => {
    let itemIdx = 0
    const itemRow = (item: (typeof job.items)[number]) => {
      const total = item.unit_price != null ? item.quantity * item.unit_price : null
      if (total != null) grandTotal += total
      const qty = item.quantity % 1 === 0 ? String(item.quantity) : item.quantity.toFixed(2)
      itemIdx += 1
      return `<tr>
        <td class="code">E${jobIdx + 1}.${itemIdx}</td>
        <td>${item.item_name}</td>
        <td class="r">${qty}</td>
        <td>${item.unit}</td>
        <td class="r">${item.unit_price != null ? fmt(item.unit_price) : '—'}</td>
        <td class="r">${total != null ? fmt(total) : '—'}</td>
      </tr>`
    }
    // Section headings and subtotals only when the job has a named section.
    // Display only — the job subtotal is still job.total.
    const { sectioned, groups } = sectionGroups(job.items, (i) => i.section_id, (i) => i.section_name)
    const itemRows = !sectioned
      ? job.items.map(itemRow).join('')
      : groups.map((g) => {
          const subtotal = g.items.reduce((sum, i) => (i.unit_price != null ? sum + i.quantity * i.unit_price : sum), 0)
          return `${g.name ? `<tr class="sec"><td colspan="6">${g.name}</td></tr>` : ''}
          ${g.items.map(itemRow).join('')}
          <tr class="secsub"><td colspan="5">Subtotal${g.name ? ` — ${g.name}` : ''}</td><td class="r">${fmt(subtotal)}</td></tr>`
        }).join('')

    return `
      <div class="job-title">${jobIdx + 1}. ${job.title}</div>
      <table>
        <thead><tr>
          <th>Code</th><th>Description</th>
          <th class="r">Qty</th><th>Unit</th>
          <th class="r">Rate</th><th class="r">Total</th>
        </tr></thead>
        <tbody>
          ${itemRows || '<tr><td colspan="6" style="color:#aaa;font-style:italic;padding:6px">No pricing entered</td></tr>'}
          <tr class="subtotal">
            <td colspan="5">Subtotal — ${job.title}</td>
            <td class="r">${fmt(job.total)}</td>
          </tr>
        </tbody>
      </table>`
  }).join('')

  return `${EXTRAS_STYLES}
<div class="pdf-page">
  <div class="hdr">
    <div class="hdr-left">
      <h1>${headerTitle}</h1>
      <div class="sub">Extras Claim · ${date}</div>
    </div>
    <div class="hdr-right">
      <img src="${LOGO_DATA_URL}" alt="Earthcare Landscapes" />
    </div>
  </div>
  ${jobSections}
  <table style="margin-top:8px">
    <tbody>
      <tr class="grand-total">
        <td colspan="5">Grand Total (ex GST)</td>
        <td class="r">${fmt(grandTotal)}</td>
      </tr>
    </tbody>
  </table>
  <div class="note">All amounts are exclusive of GST. GST of 10% applies.</div>
</div>`
}

// ── PDF download via html2pdf.js ──────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stampPageNumbers(pdf: any) {
  const pageCount = pdf.internal.getNumberOfPages()
  const pageWidth  = pdf.internal.pageSize.getWidth()
  const pageHeight = pdf.internal.pageSize.getHeight()
  for (let i = 1; i <= pageCount; i++) {
    pdf.setPage(i)
    pdf.setFontSize(8)
    pdf.setTextColor(150)
    pdf.text(`Page ${i} of ${pageCount}`, pageWidth / 2, pageHeight - 10, { align: 'center' })
  }
}

async function downloadPDF(
  contentHtml: string,
  filename: string,
  onError: (msg: string) => void,
  onDone: () => void,
  pageNumbers = false
) {
  // Create a plain element with NO inline positioning styles.
  //
  // Why: html2pdf deep-clones whatever element we pass and appends the clone
  // as a child of its own positioned container (.html2pdf__container).
  // Any inline position/left/top we put on our element is cloned too, and
  // would displace the content inside html2pdf's container — causing a blank PDF.
  //
  // html2pdf's own toContainer() sets position, width, and background on its
  // wrapper div, and has a built-in 10ms setTimeout before capturing — so we
  // don't need to manage timing or DOM insertion ourselves.
  //
  // Styles are scoped to .html2pdf__container in the <style> tag so they
  // never leak to the live page (html2pdf puts that class on its own wrapper).
  const el = document.createElement('div')
  el.innerHTML = contentHtml

  try {
    const { default: html2pdf } = await import('html2pdf.js')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const worker = (html2pdf() as any)
      .set({
        margin: 0,
        filename,
        image:       { type: 'jpeg', quality: 0.97 },
        html2canvas: { scale: 2, useCORS: true, logging: false, backgroundColor: '#ffffff' },
        jsPDF:       { unit: 'mm', format: 'a4', orientation: 'portrait' },
        pagebreak:   { mode: ['css', 'legacy'] },
      })
      .from(el)

    let blob: Blob
    if (pageNumbers) {
      const pdf = await worker.toPdf().get('pdf')
      stampPageNumbers(pdf)
      blob = pdf.output('blob')
    } else {
      blob = await worker.outputPdf('blob')
    }
    // Download on desktop, share sheet on iPhone / iPad.
    await saveBlob(blob, filename)
  } catch {
    onError('Failed to generate PDF. Please try again.')
  } finally {
    onDone()
  }
}

// ── Main component ────────────────────────────────────────────────────────────

export default function InvoicesView({
  sites, isAdmin, hidePricing, onHidePricingChange,
}: {
  sites: SiteData[]
  isAdmin: boolean
  hidePricing: boolean
  onHidePricingChange: (value: boolean) => void
}) {
  const router = useRouter()
  const [expandedSites, setExpandedSites] = useState<Set<string>>(new Set())
  // Stages start collapsed by default
  const [expandedStages, setExpandedStages] = useState<Set<string>>(new Set())
  // Flag maps follow the server data on every refresh (only ids whose server
  // value changed are replaced), so they never show stale flags.
  const allLots      = sites.flatMap((s) => s.stages.flatMap((st) => st.lots))
  const allExtraJobs = sites.flatMap((s) => s.stages.flatMap((st) => st.extraJobs))
  const [invoicedMap, setInvoicedMap]                 = useSyncedFlagMap(allLots.map((l) => [l.id, l.invoiced]))
  const [pendingReviewMap, setPendingReviewMap]       = useSyncedFlagMap(allLots.map((l) => [l.id, l.pendingReview]))
  const [approvedMap, setApprovedMap]                 = useSyncedFlagMap(allLots.map((l) => [l.id, l.approvedForInvoicing]))
  const [extraJobCompleteMap, setExtraJobCompleteMap] = useSyncedFlagMap(allExtraJobs.map((j) => [j.id, j.status === 'complete']))
  const [extraJobPendingMap, setExtraJobPendingMap]   = useSyncedFlagMap(allExtraJobs.map((j) => [j.id, j.pendingReview]))
  const [extraJobApprovedMap, setExtraJobApprovedMap] = useSyncedFlagMap(allExtraJobs.map((j) => [j.id, j.approvedForInvoicing]))
  const [extraJobInvoicedMap, setExtraJobInvoicedMap] = useSyncedFlagMap(allExtraJobs.map((j) => [j.id, j.invoiced]))
  const [selectedLots, setSelectedLots]           = useState<Set<string>>(new Set())
  const [selectedExtraJobs, setSelectedExtraJobs] = useState<Set<string>>(new Set())
  const [generating, setGenerating]               = useState<Set<string>>(new Set())
  const [actionError, setActionError]             = useState<string | null>(null)

  // ── Helpers ────────────────────────────────────────────────────────────────

  function startGen(id: string) {
    setGenerating((prev) => new Set([...prev, id]))
    setActionError(null)
  }
  function endGen(id: string) {
    setGenerating((prev) => { const n = new Set(prev); n.delete(id); return n })
  }

  function toggleSite(siteId: string) {
    setExpandedSites((prev) => {
      const next = new Set(prev)
      if (next.has(siteId)) { next.delete(siteId) } else { next.add(siteId) }
      return next
    })
  }

  function toggleStage(stageId: string) {
    setExpandedStages((prev) => {
      const next = new Set(prev)
      if (next.has(stageId)) { next.delete(stageId) } else { next.add(stageId) }
      return next
    })
  }

  function toggleLotSelection(lotId: string) {
    setSelectedLots((prev) => {
      const next = new Set(prev)
      if (next.has(lotId)) { next.delete(lotId) } else { next.add(lotId) }
      return next
    })
  }

  function toggleStageSelection(stage: StageData, checked: boolean) {
    setSelectedLots((prev) => {
      const next = new Set(prev)
      stage.lots.forEach((l) => { if (checked) next.add(l.id); else next.delete(l.id) })
      return next
    })
  }

  function handleToggleInvoiced(lotId: string, current: boolean) {
    const next = !current
    setInvoicedMap((prev) => ({ ...prev, [lotId]: next }))
    setActionError(null)
    const fd = new FormData()
    fd.set('lot_id', lotId)
    fd.set('value', String(next))
    toggleInvoiced(null, fd).then((result) => {
      if (result?.error) {
        setInvoicedMap((prev) => ({ ...prev, [lotId]: current }))
        setActionError(result.error)
      }
    })
  }

  function handleTogglePendingReview(lotId: string, current: boolean) {
    const next = !current
    if (next && approvedMap[lotId]) {
      setActionError(UNAPPROVE_FIRST)
      return
    }
    setPendingReviewMap((prev) => ({ ...prev, [lotId]: next }))
    setActionError(null)
    const fd = new FormData()
    fd.set('lot_id', lotId)
    fd.set('value', String(next))
    togglePendingReview(null, fd).then((result) => {
      if (result?.error) {
        setPendingReviewMap((prev) => ({ ...prev, [lotId]: current }))
        setActionError(result.error)
      }
    })
  }

  function handleToggleApprovedForInvoicing(lotId: string, current: boolean) {
    const next = !current
    const prevPending = pendingReviewMap[lotId] ?? false
    setApprovedMap((prev) => ({ ...prev, [lotId]: next }))
    if (next) setPendingReviewMap((prev) => ({ ...prev, [lotId]: false }))
    setActionError(null)
    const fd = new FormData()
    fd.set('lot_id', lotId)
    fd.set('value', String(next))
    toggleApprovedForInvoicing(null, fd).then((result) => {
      if (result?.error) {
        setApprovedMap((prev) => ({ ...prev, [lotId]: current }))
        // A failed approval didn't clear Pending review — show it again
        if (next) setPendingReviewMap((prev) => ({ ...prev, [lotId]: prevPending }))
        setActionError(result.error)
      }
    })
  }

  function handleToggleExtraJobComplete(jobId: string, current: boolean) {
    const next = !current
    setExtraJobCompleteMap((prev) => ({ ...prev, [jobId]: next }))
    setActionError(null)
    const fd = new FormData()
    fd.set('extra_job_id', jobId)
    fd.set('value', String(next))
    toggleExtraJobComplete(null, fd).then((result) => {
      if (result?.error) {
        setExtraJobCompleteMap((prev) => ({ ...prev, [jobId]: current }))
        setActionError(result.error)
      }
    })
  }

  function handleToggleExtraJobPendingReview(jobId: string, current: boolean) {
    const next = !current
    if (next && extraJobApprovedMap[jobId]) {
      setActionError(UNAPPROVE_FIRST_EXTRA_JOB)
      return
    }
    setExtraJobPendingMap((prev) => ({ ...prev, [jobId]: next }))
    setActionError(null)
    const fd = new FormData()
    fd.set('extra_job_id', jobId)
    fd.set('value', String(next))
    toggleExtraJobPendingReview(null, fd).then((result) => {
      if (result?.error) {
        setExtraJobPendingMap((prev) => ({ ...prev, [jobId]: current }))
        setActionError(result.error)
      }
    })
  }

  function handleToggleExtraJobApprovedForInvoicing(jobId: string, current: boolean) {
    const next = !current
    const prevPending = extraJobPendingMap[jobId] ?? false
    setExtraJobApprovedMap((prev) => ({ ...prev, [jobId]: next }))
    if (next) setExtraJobPendingMap((prev) => ({ ...prev, [jobId]: false }))
    setActionError(null)
    const fd = new FormData()
    fd.set('extra_job_id', jobId)
    fd.set('value', String(next))
    toggleExtraJobApprovedForInvoicing(null, fd).then((result) => {
      if (result?.error) {
        setExtraJobApprovedMap((prev) => ({ ...prev, [jobId]: current }))
        if (next) setExtraJobPendingMap((prev) => ({ ...prev, [jobId]: prevPending }))
        setActionError(result.error)
      }
    })
  }

  function handleToggleExtraJobInvoiced(jobId: string, current: boolean) {
    const next = !current
    setExtraJobInvoicedMap((prev) => ({ ...prev, [jobId]: next }))
    setActionError(null)
    const fd = new FormData()
    fd.set('extra_job_id', jobId)
    fd.set('value', String(next))
    toggleExtraJobInvoiced(null, fd).then((result) => {
      if (result?.error) {
        setExtraJobInvoicedMap((prev) => ({ ...prev, [jobId]: current }))
        setActionError(result.error)
      }
    })
  }

  function toggleExtraJobSelection(jobId: string) {
    setSelectedExtraJobs((prev) => {
      const next = new Set(prev)
      if (next.has(jobId)) { next.delete(jobId) } else { next.add(jobId) }
      return next
    })
  }

  async function exportSelectedExtras() {
    const genId = 'extras-batch'
    startGen(genId)
    try {
      const jobIds = [...selectedExtraJobs]
      const data = await getExtraJobsPricing(jobIds)
      if (data.length === 0) { setActionError('No pricing data for selected extra jobs.'); return }
      // Determine header title from context
      const siteNames: string[] = []
      for (const site of sites) {
        for (const stage of site.stages) {
          if (stage.extraJobs.some((j) => selectedExtraJobs.has(j.id))) {
            siteNames.push(site.name)
          }
        }
      }
      const headerTitle = [...new Set(siteNames)].join(' / ') || 'Extras Claim'
      const html     = buildExtrasHtml(data, headerTitle)
      const filename = slug(...[...new Set(siteNames)], 'Extras-Claim') + '.pdf'
      downloadPDF(html, filename, setActionError, () => {})
    } catch {
      setActionError('Failed to export extras claim.')
    } finally {
      endGen(genId)
    }
  }

  // ── Export functions ───────────────────────────────────────────────────────

  function exportLotClaimSheet(site: SiteData, stageName: string, lot: LotRow) {
    if (!canProduceClaimSheet(lot)) {
      setActionError(`Lot ${lot.lotNumber} has no Final quant sheet — no claim sheet available.`)
      return
    }
    const genId    = lot.id
    const filename = slug(site.name, stageName, 'Lot', lot.lotNumber, 'Claim') + '.pdf'
    startGen(genId)
    const logoSrc = LOGO_DATA_URL
    const content = CLAIM_STYLES + claimSheetBody(site, stageName, lot, invoicedMap[lot.id] ?? lot.invoiced, logoSrc, hidePricing)
    downloadPDF(content, filename, setActionError, () => endGen(genId), true)
  }

  // Fetches full claim data (description/notes/finance notes/line items —
  // none of which live on ExtraJobRow) then renders via the shared
  // pdfClient renderer, same one used for invoice-run snapshots.
  function exportExtraJobPdf(job: ExtraJobRow) {
    const genId = job.id
    startGen(genId)
    getClaimExtraJobData(job.id)
      .then((result) => {
        if (result.error || !result.data) {
          setActionError(result.error ?? 'Failed to generate PDF.')
          endGen(genId)
          return
        }
        const data = result.data
        generateExtraJobPdfBlob(data)
          .then((blob) => downloadBlob(blob, extraJobPdfFilename(data)))
          .catch(() => setActionError('Failed to generate PDF. Please try again.'))
          .finally(() => endGen(genId))
      })
      .catch(() => {
        setActionError('Failed to generate PDF. Please try again.')
        endGen(genId)
      })
  }

  function exportSelectedClaimSheets() {
    const genId = 'batch'
    // Collect selected lots in site → stage → lot order
    type LotCtx = { site: SiteData; stageName: string; lot: LotRow }
    const candidates: LotCtx[] = []
    for (const site of sites) {
      for (const stage of site.stages) {
        for (const lot of stage.lots) {
          if (selectedLots.has(lot.id)) candidates.push({ site, stageName: stage.name, lot })
        }
      }
    }
    // Lots with no Final quant sheet (and no contract price) are left out —
    // their only figures are the Estimate, which must not go on a claim sheet.
    const skipped  = candidates.filter(({ lot }) => !canProduceClaimSheet(lot))
    const selected = candidates.filter(({ lot }) => canProduceClaimSheet(lot))
    if (skipped.length > 0) {
      setActionError(
        `Skipped ${skipped.map(({ lot }) => `Lot ${lot.lotNumber}`).join(', ')} — no Final quant sheet.`
      )
    }
    if (selected.length === 0) return

    // Determine filename context
    const siteNames  = [...new Set(selected.map((x) => x.site.name))]
    const stageNames = [...new Set(selected.map((x) => x.stageName))]
    const filename   = siteNames.length === 1 && stageNames.length === 1
      ? slug(siteNames[0], stageNames[0], 'Claims') + '.pdf'
      : siteNames.length === 1
        ? slug(siteNames[0], 'Claims') + '.pdf'
        : 'Claims.pdf'

    startGen(genId)
    const logoSrc = LOGO_DATA_URL

    // Build combined content: one lot body per page
    const bodies = selected.map(({ site, stageName, lot }, i) =>
      `<div${i > 0 ? ' class="page-break"' : ''}>${claimSheetBody(site, stageName, lot, invoicedMap[lot.id] ?? lot.invoiced, logoSrc, hidePricing)}</div>`
    )
    const content = CLAIM_STYLES + bodies.join('')

    downloadPDF(content, filename, setActionError, () => endGen(genId), true)
  }

  function exportStageSummary(site: SiteData, stage: StageData) {
    const genId    = `summary-${stage.id}`
    const filename = slug(site.name, stage.name, 'Summary') + '.pdf'
    startGen(genId)
    const logoSrc = LOGO_DATA_URL
    const content = SUMMARY_STYLES + stageSummaryBody(site, stage, invoicedMap, logoSrc)
    downloadPDF(content, filename, setActionError, () => endGen(genId))
  }

  // ── Render ─────────────────────────────────────────────────────────────────

  if (sites.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-surface px-4 py-16 text-center">
        <p className="text-sm font-medium text-fg-muted">No active sites with lots</p>
        <p className="mt-1 text-sm text-fg-muted">
          Lots will appear here once stages are added to an active site.
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-3">

      {/* Selection action bar — appears when lots or extra jobs are selected */}
      {(selectedLots.size > 0 || selectedExtraJobs.size > 0) && (
        <div className="sticky top-14 md:top-0 z-10 flex items-center justify-between gap-3 rounded-xl border border-green-200 bg-accent-dim px-4 py-2.5">
          <span className="text-sm font-medium text-accent-fg">
            {[
              selectedLots.size > 0      ? `${selectedLots.size} lot${selectedLots.size !== 1 ? 's' : ''}` : null,
              selectedExtraJobs.size > 0 ? `${selectedExtraJobs.size} extra job${selectedExtraJobs.size !== 1 ? 's' : ''}` : null,
            ].filter(Boolean).join(' · ')} selected
          </span>
          <div className="flex items-center gap-2 flex-wrap">
            {selectedLots.size > 0 && (
              <label className="flex items-center gap-1.5 text-xs text-fg-secondary cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={hidePricing}
                  onChange={(e) => onHidePricingChange(e.target.checked)}
                  className="h-4 w-4 rounded border-border text-accent-fg focus:ring-green-600 cursor-pointer"
                />
                Hide pricing
              </label>
            )}
            {selectedLots.size > 0 && (
              <button
                type="button"
                onClick={exportSelectedClaimSheets}
                disabled={generating.has('batch')}
                className="flex items-center gap-1.5 rounded-lg bg-green-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-800 disabled:opacity-60 transition-colors"
              >
                {generating.has('batch') ? <Spinner /> : <PdfIcon />}
                {generating.has('batch') ? 'Generating…' : 'Export claim sheets'}
              </button>
            )}
            {selectedExtraJobs.size > 0 && (
              <button
                type="button"
                onClick={exportSelectedExtras}
                disabled={generating.has('extras-batch')}
                className="flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-60 transition-colors"
              >
                {generating.has('extras-batch') ? <Spinner /> : <PdfIcon />}
                {generating.has('extras-batch') ? 'Generating…' : 'Export extras claim'}
              </button>
            )}
            <button
              type="button"
              onClick={() => { setSelectedLots(new Set()); setSelectedExtraJobs(new Set()) }}
              className="text-xs text-accent-fg hover:text-green-900"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Site cards */}
      {sites.map((site) => {
        const isExpanded        = expandedSites.has(site.id)
        const totalLots         = site.stages.reduce((n, st) => n + st.lots.length, 0)
        const sitePendingCount  = site.stages.reduce((n, st) => n + st.lots.filter((l) => pendingReviewMap[l.id] ?? l.pendingReview).length, 0)
        const siteApprovedCount = site.stages.reduce((n, st) => n + st.lots.filter((l) => approvedMap[l.id] ?? l.approvedForInvoicing).length, 0)

        return (
          <div key={site.id} className="rounded-xl border border-border bg-surface overflow-hidden">

            <button
              type="button"
              onClick={() => toggleSite(site.id)}
              className="w-full flex items-center gap-3 px-5 py-4 text-left hover:bg-surface-raised transition-colors"
            >
              <svg className={`h-4 w-4 text-fg-muted shrink-0 transition-transform ${isExpanded ? '' : '-rotate-90'}`}
                fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
              </svg>
              <span className="text-base font-semibold text-fg flex-1">{site.name}</span>
              {site.clientContact && (
                <span className="text-xs text-fg-muted shrink-0 hidden sm:block">{site.clientContact}</span>
              )}
              <span className="text-xs text-fg-muted shrink-0 flex items-center gap-2">
                <span>{site.stages.length} stage{site.stages.length !== 1 ? 's' : ''} · {totalLots} lot{totalLots !== 1 ? 's' : ''}</span>
                {sitePendingCount > 0 && <span className="rounded-full bg-amber-100 dark:bg-amber-900/30 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400">{sitePendingCount} pending</span>}
                {siteApprovedCount > 0 && <span className="rounded-full bg-accent-dim px-2 py-0.5 text-xs text-accent-fg">{siteApprovedCount} approved</span>}
              </span>
            </button>

            {isExpanded && (
              <div className="border-t border-border-subtle divide-y divide-border-subtle">
                {site.stages.map((stage) => {
                  // Final Amount always shows the Final quant sheet total, even for
                  // contract-priced lots; lots with no Final contribute nothing.
                  const hasAnyFinal   = stage.lots.some((l) => l.hasFinal)
                  const totStdDisplay = stage.lots.reduce((s, l) => s + l.standardAmount, 0)
                  const totExtra      = stage.lots.reduce((s, l) => s + billedClientExtras(l), 0)
                  const totAmt             = stage.lots.reduce((s, l) => s + (confirmedTotal(l) ?? 0), 0)
                  // Estimates standing in for lots with no Final and no contract price —
                  // kept out of totAmt and shown separately as "(est.)".
                  const totEstFallback     = stage.lots.reduce((s, l) => s + (estimateFallbackTotal(l) ?? 0), 0)
                  const totEstimate        = stage.lots.reduce((s, l) => s + (l.estimateTotal ?? 0), 0)
                  const stagePendingCount  = stage.lots.filter((l) => pendingReviewMap[l.id] ?? l.pendingReview).length
                  const stageApprovedCount = stage.lots.filter((l) => approvedMap[l.id] ?? l.approvedForInvoicing).length
                  const allSel             = stage.lots.length > 0 && stage.lots.every((l) => selectedLots.has(l.id))
                  const someSel       = stage.lots.some((l) => selectedLots.has(l.id))
                  const summaryId     = `summary-${stage.id}`
                  const isStageExpanded = expandedStages.has(stage.id)

                  return (
                    <div key={stage.id} className="border-b border-border-subtle last:border-0">

                      {/* Stage header — click to expand/collapse */}
                      <div className="flex items-center gap-3 px-5 py-3 flex-wrap">
                        <input
                          type="checkbox"
                          checked={allSel}
                          ref={(el) => { if (el) el.indeterminate = someSel && !allSel }}
                          onChange={(e) => toggleStageSelection(stage, e.target.checked)}
                          className="h-4 w-4 rounded border-border text-accent-fg focus:ring-green-600 cursor-pointer shrink-0"
                        />
                        <button
                          type="button"
                          onClick={() => toggleStage(stage.id)}
                          className="flex items-center gap-2 flex-1 text-left hover:opacity-75 transition-opacity"
                        >
                          <svg className={`h-3.5 w-3.5 text-fg-muted shrink-0 transition-transform ${isStageExpanded ? '' : '-rotate-90'}`}
                            fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
                          </svg>
                          <h3 className="text-sm font-semibold text-fg-secondary">{stage.name}</h3>
                          <span className="text-xs text-fg-muted flex items-center gap-2">
                            <span>
                              {stage.lots.length} lot{stage.lots.length !== 1 ? 's' : ''}
                              {stage.extraJobs.length > 0 && ` · ${stage.extraJobs.length} extra job${stage.extraJobs.length !== 1 ? 's' : ''}`}
                              {totAmt > 0 && ` · ${fmt(totAmt)}`}
                            </span>
                            {stagePendingCount > 0 && <span className="rounded-full bg-amber-100 dark:bg-amber-900/30 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400">{stagePendingCount} pending</span>}
                            {stageApprovedCount > 0 && <span className="rounded-full bg-accent-dim px-2 py-0.5 text-xs text-accent-fg">{stageApprovedCount} approved</span>}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => exportStageSummary(site, stage)}
                          disabled={generating.has(summaryId)}
                          className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-fg-muted hover:bg-surface-raised disabled:opacity-60 transition-colors shrink-0"
                        >
                          {generating.has(summaryId) ? <Spinner /> : <PdfIcon />}
                          {generating.has(summaryId) ? 'Generating…' : 'Export stage summary'}
                        </button>
                      </div>

                      {/* Stage content — shown only when expanded */}
                      {isStageExpanded && <div className="px-5 pb-4">

                      <div className="overflow-x-auto">
                        <table className="w-full text-sm border-collapse">
                          <thead>
                            <tr className="border-b border-border">
                              <th className="pb-2 pr-3 w-8"></th>
                              <th className="text-left text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 pr-6 whitespace-nowrap">Lot</th>
                              <th className="text-left text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 pr-6 whitespace-nowrap">Home Design</th>
                              <th className="text-center text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Build Complete</th>
                              <th className="text-right text-xs font-semibold text-fg-muted uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Estimate</th>
                              <th className="text-right text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Final Amount</th>
                              <th className="text-right text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Client Extras</th>
                              <th className="text-right text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Total</th>
                              <th className="text-center text-xs font-semibold text-amber-600 uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Pending</th>
                              <th className="text-center text-xs font-semibold text-accent-fg uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Approved</th>
                              <th className="text-center text-xs font-semibold text-blue-600 dark:text-blue-400 uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Invoiced</th>
                              <th className="pb-2 pl-2 w-7"></th>
                            </tr>
                          </thead>
                          <tbody>
                            {stage.lots.map((lot) => {
                              const total    = confirmedTotal(lot)
                              const estTotal = estimateFallbackTotal(lot)
                              const invoiced = invoicedMap[lot.id] ?? lot.invoiced
                              const selected = selectedLots.has(lot.id)
                              const genning  = generating.has(lot.id)
                              const lotUrl   = `/sites/${site.id}/stages/${stage.id}/lots/${lot.id}`

                              return (
                                <Fragment key={lot.id}>
                                <tr
                                  onClick={() => router.push(lotUrl)}
                                  className={`border-b border-border-subtle transition-colors cursor-pointer ${selected ? 'bg-accent-dim' : 'hover:bg-surface-raised'}`}
                                >
                                  <td className="py-2.5 pr-3" onClick={e => e.stopPropagation()}>
                                    <input
                                      type="checkbox"
                                      checked={selected}
                                      onChange={() => toggleLotSelection(lot.id)}
                                      className="h-4 w-4 rounded border-border text-accent-fg focus:ring-green-600 cursor-pointer"
                                    />
                                  </td>
                                  <td className="py-2.5 pr-6 font-medium text-fg whitespace-nowrap">
                                    Lot {lot.lotNumber}
                                    {lot.contractPrice != null && (
                                      <span className="ml-1.5 rounded-full bg-purple-100 dark:bg-purple-900/30 px-2 py-0.5 text-xs font-medium text-purple-700 dark:text-purple-400">Contract</span>
                                    )}
                                  </td>
                                  <td className="py-2.5 pr-6 text-fg-secondary whitespace-nowrap">
                                    {lot.homeDesign || <span className="text-fg-muted">—</span>}
                                  </td>
                                  <td className="py-2.5 px-3 text-center">
                                    {lot.buildComplete ? <span className="text-green-600 font-semibold">✓</span> : <span className="text-fg-muted">—</span>}
                                  </td>
                                  <td className="py-2.5 px-3 text-right tabular-nums text-fg-muted">
                                    {lot.estimateTotal != null ? fmt(lot.estimateTotal) : <span className="text-fg-muted">—</span>}
                                  </td>
                                  <td className="py-2.5 px-3 text-right tabular-nums text-fg-secondary">
                                    {lot.hasFinal ? fmt(lot.standardAmount) : <span className="text-fg-muted">—</span>}
                                  </td>
                                  <td className="py-2.5 px-3 text-right tabular-nums text-fg-secondary">
                                    {lot.clientExtrasAmount <= 0 ? <span className="text-fg-muted">—</span>
                                      : lot.contractPrice != null
                                        // Info only — never added on top of a contract price
                                        ? <span className="text-fg-muted line-through" title="Not added — contract price is the full amount">{fmt(lot.clientExtrasAmount)}</span>
                                        : fmt(lot.clientExtrasAmount)}
                                  </td>
                                  <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-fg whitespace-nowrap">
                                    {total != null ? fmt(total)
                                      : estTotal != null ? <span className="font-normal text-fg-muted">{fmt(estTotal)} <span className="text-xs">(est.)</span></span>
                                      : <span className="font-normal text-fg-muted">—</span>}
                                  </td>
                                  <td className="py-2.5 px-3 text-center" onClick={e => e.stopPropagation()}>
                                    <button
                                      type="button"
                                      disabled={!isAdmin}
                                      onClick={() => handleTogglePendingReview(lot.id, pendingReviewMap[lot.id] ?? lot.pendingReview)}
                                      title={(approvedMap[lot.id] ?? lot.approvedForInvoicing) && !(pendingReviewMap[lot.id] ?? lot.pendingReview) ? 'Un-approve first' : undefined}
                                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-40 ${
                                        (approvedMap[lot.id] ?? lot.approvedForInvoicing) && !(pendingReviewMap[lot.id] ?? lot.pendingReview) ? 'opacity-50 ' : ''
                                      }${
                                        (pendingReviewMap[lot.id] ?? lot.pendingReview)
                                          ? 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400'
                                          : 'bg-surface-raised text-fg-muted hover:bg-border'
                                      }`}
                                    >
                                      Pending
                                    </button>
                                  </td>
                                  <td className="py-2.5 px-3 text-center" onClick={e => e.stopPropagation()}>
                                    <button
                                      type="button"
                                      disabled={!isAdmin}
                                      onClick={() => handleToggleApprovedForInvoicing(lot.id, approvedMap[lot.id] ?? lot.approvedForInvoicing)}
                                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-40 ${
                                        (approvedMap[lot.id] ?? lot.approvedForInvoicing)
                                          ? 'bg-accent-dim text-accent-fg'
                                          : 'bg-surface-raised text-fg-muted hover:bg-border'
                                      }`}
                                    >
                                      Approved
                                    </button>
                                  </td>
                                  <td className="py-2.5 px-3 text-center" onClick={e => e.stopPropagation()}>
                                    <button
                                      type="button"
                                      onClick={() => handleToggleInvoiced(lot.id, invoiced)}
                                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors whitespace-nowrap ${
                                        invoiced
                                          ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400'
                                          : 'bg-surface-raised text-fg-muted hover:bg-border'
                                      }`}
                                    >
                                      {invoiced ? 'Invoiced' : 'Invoice'}
                                    </button>
                                  </td>
                                  <td className="py-2.5 pl-2" onClick={e => e.stopPropagation()}>
                                    <button
                                      type="button"
                                      onClick={() => exportLotClaimSheet(site, stage.name, lot)}
                                      disabled={genning}
                                      title="Download claim sheet PDF"
                                      className="text-fg-muted hover:text-fg-secondary disabled:opacity-40 transition-colors"
                                    >
                                      {genning ? <Spinner /> : <PdfIcon />}
                                    </button>
                                  </td>
                                </tr>
                                </Fragment>
                              )
                            })}

                            <tr className="border-t-2 border-border bg-surface-raised">
                              <td colSpan={4} className="py-2.5 pr-6 font-semibold text-fg-secondary">Stage Total</td>
                              <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-fg-muted">{totEstimate > 0 ? fmt(totEstimate) : <span className="text-fg-muted">—</span>}</td>
                              <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-fg-secondary">{hasAnyFinal ? fmt(totStdDisplay) : <span className="text-fg-muted">—</span>}</td>
                              <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-fg-secondary">
                                {totExtra > 0 ? fmt(totExtra) : <span className="text-fg-muted">—</span>}
                              </td>
                              <td className="py-2.5 px-3 text-right tabular-nums font-bold text-fg whitespace-nowrap">
                                {fmt(totAmt)}
                                {totEstFallback > 0 && (
                                  <div className="text-xs font-normal text-fg-muted">+ {fmt(totEstFallback)} (est.)</div>
                                )}
                              </td>
                              <td colSpan={4} />
                            </tr>
                          </tbody>
                        </table>
                      </div>

                      {/* Extra jobs section */}
                      {stage.extraJobs.length > 0 && (
                        <div className="mt-3">
                          <p className="text-xs font-semibold text-fg-secondary uppercase tracking-wide mb-2">
                            Extra Jobs
                          </p>
                          <div className="rounded-xl border border-border overflow-hidden">
                            <div className="overflow-x-auto">
                              <table className="w-full text-sm border-collapse">
                                <thead>
                                  <tr className="border-b border-border">
                                    <th className="pb-2 pl-4 pr-3 w-8"></th>
                                    <th className="text-left text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 pr-6 whitespace-nowrap">Job</th>
                                    <th className="text-right text-xs font-semibold text-fg-muted uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Quoted Amount</th>
                                    <th className="text-right text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Final Amount</th>
                                    <th className="text-center text-xs font-semibold text-amber-600 uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Pending</th>
                                    <th className="text-center text-xs font-semibold text-accent-fg uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Approved</th>
                                    <th className="text-center text-xs font-semibold text-blue-600 dark:text-blue-400 uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Invoiced</th>
                                    <th className="text-left text-xs font-semibold text-fg-secondary uppercase tracking-wide pb-2 px-3 whitespace-nowrap">Finance Notes</th>
                                    <th className="pb-2 pr-4 w-8"></th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {stage.extraJobs.map((job) => {
                                    const jobGenning  = generating.has(job.id)
                                    const jobComplete = extraJobCompleteMap[job.id] ?? (job.status === 'complete')
                                    const jobPending  = extraJobPendingMap[job.id] ?? job.pendingReview
                                    const jobApproved = extraJobApprovedMap[job.id] ?? job.approvedForInvoicing
                                    const jobInvoiced = extraJobInvoicedMap[job.id] ?? job.invoiced
                                    return (
                                      <Fragment key={job.id}>
                                      <tr
                                        onClick={() => router.push(`/sites/${site.id}/stages/${stage.id}/extra-jobs/${job.id}`)}
                                        className={`border-b border-border-subtle last:border-0 transition-colors cursor-pointer ${selectedExtraJobs.has(job.id) ? 'bg-amber-50 dark:bg-amber-900/20' : 'hover:bg-surface-raised'}`}
                                      >
                                        <td className="py-2.5 pl-4 pr-3" onClick={e => e.stopPropagation()}>
                                          <input
                                            type="checkbox"
                                            checked={selectedExtraJobs.has(job.id)}
                                            onChange={() => toggleExtraJobSelection(job.id)}
                                            className="h-4 w-4 rounded border-border text-amber-600 focus:ring-amber-500 cursor-pointer"
                                          />
                                        </td>
                                        <td className="py-2.5 pr-6">
                                          <div className="flex items-center gap-2">
                                            <button
                                              type="button"
                                              onClick={(e) => { e.stopPropagation(); handleToggleExtraJobComplete(job.id, jobComplete) }}
                                              className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                                                jobComplete
                                                  ? 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400'
                                                  : 'bg-surface-raised text-fg-muted hover:bg-border'
                                              }`}
                                            >
                                              {jobComplete ? 'Completed' : 'Complete'}
                                            </button>
                                            <span className="text-sm text-fg-secondary truncate">{job.title}</span>
                                          </div>
                                        </td>
                                        <td className="py-2.5 px-3 text-right tabular-nums text-fg-muted">
                                          {job.quotedAmount != null ? fmt(job.quotedAmount) : <span className="text-fg-muted">—</span>}
                                        </td>
                                        <td className="py-2.5 px-3 text-right tabular-nums text-fg-secondary">
                                          {job.total > 0 ? fmt(job.total) : <span className="text-fg-muted">—</span>}
                                        </td>
                                        <td className="py-2.5 px-3 text-center" onClick={e => e.stopPropagation()}>
                                          <button
                                            type="button"
                                            disabled={!isAdmin}
                                            onClick={() => handleToggleExtraJobPendingReview(job.id, jobPending)}
                                            title={jobApproved && !jobPending ? 'Un-approve first' : undefined}
                                            className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-40 ${
                                              jobApproved && !jobPending ? 'opacity-50 ' : ''
                                            }${
                                              jobPending
                                                ? 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400'
                                                : 'bg-surface-raised text-fg-muted hover:bg-border'
                                            }`}
                                          >
                                            Pending
                                          </button>
                                        </td>
                                        <td className="py-2.5 px-3 text-center" onClick={e => e.stopPropagation()}>
                                          <button
                                            type="button"
                                            disabled={!isAdmin}
                                            onClick={() => handleToggleExtraJobApprovedForInvoicing(job.id, jobApproved)}
                                            className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-40 ${
                                              jobApproved
                                                ? 'bg-accent-dim text-accent-fg'
                                                : 'bg-surface-raised text-fg-muted hover:bg-border'
                                            }`}
                                          >
                                            Approved
                                          </button>
                                        </td>
                                        <td className="py-2.5 pr-4 text-center" onClick={e => e.stopPropagation()}>
                                          <button
                                            type="button"
                                            onClick={() => handleToggleExtraJobInvoiced(job.id, jobInvoiced)}
                                            className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors whitespace-nowrap ${
                                              jobInvoiced
                                                ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400'
                                                : 'bg-surface-raised text-fg-muted hover:bg-border'
                                            }`}
                                          >
                                            {jobInvoiced ? 'Invoiced' : 'Invoice'}
                                          </button>
                                        </td>
                                        <td className="py-2.5 px-3" onClick={e => e.stopPropagation()}>
                                          {isAdmin ? (
                                            <FinanceNotesField extraJobId={job.id} financeNotes={job.financeNotes} />
                                          ) : (
                                            <span className="text-xs text-fg-muted">{job.financeNotes ?? '—'}</span>
                                          )}
                                        </td>
                                        <td className="py-2.5 pr-4 pl-2" onClick={e => e.stopPropagation()}>
                                          <button
                                            type="button"
                                            onClick={() => exportExtraJobPdf(job)}
                                            disabled={jobGenning}
                                            title="Download extra job PDF"
                                            className="text-fg-muted hover:text-fg-secondary disabled:opacity-40 transition-colors"
                                          >
                                            {jobGenning ? <Spinner /> : <PdfIcon />}
                                          </button>
                                        </td>
                                      </tr>
                                      </Fragment>
                                    )
                                  })}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        </div>
                      )}

                      {/* Progress claims — contract-priced stages only */}
                      {stage.isContractPricing && (
                        <ProgressClaimsSection
                          stageId={stage.id}
                          initialClaims={stage.progressClaims}
                          totalContractValue={stage.totalContractValue}
                          isAdmin={isAdmin}
                        />
                      )}

                      </div>}{/* end isStageExpanded */}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}

      {actionError && (
        <p className="rounded-lg bg-red-50 dark:bg-red-900/20 px-3 py-2 text-sm text-red-700 dark:text-red-400">{actionError}</p>
      )}
    </div>
  )
}

function PdfIcon() {
  return (
    <svg className="h-3.5 w-3.5 shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
    </svg>
  )
}

function Spinner() {
  return (
    <svg className="h-3.5 w-3.5 shrink-0 animate-spin" fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
    </svg>
  )
}
