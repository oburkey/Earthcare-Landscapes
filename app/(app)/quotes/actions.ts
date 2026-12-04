'use server'

import { requireAuth } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath, revalidateTag } from 'next/cache'

type SavedSectionItem = {
  description: string
  qty: number
  unit: string
  rate: number
  orderIndex: number
}

type SavedSection = {
  name: string
  orderIndex: number
  items: SavedSectionItem[]
  overrideSubtotal?: number | null
  excludeFromTotal?: boolean
}

// New DB ids from a save, in the same order as the sections/items sent —
// replaceSections recreates every row, so the client must swap these in
// before any further drag-and-drop reorder can target the right rows.
export type SavedQuoteIds = { id: string; itemIds: string[] }[]

// Replaces all of a quote's sections + items with the given set — same
// delete-then-reinsert pattern used for lot_quote_items in
// sites/[siteId]/stages/[stageId]/lots/[lotId]/quote-actions.ts.
async function replaceSections(
  supabase: Awaited<ReturnType<typeof createClient>>,
  quoteId: string,
  sections: SavedSection[]
): Promise<{ error: string } | { ids: SavedQuoteIds }> {
  const { error: deleteError } = await supabase
    .from('quote_sections')
    .delete()
    .eq('quote_id', quoteId)
  if (deleteError) return { error: deleteError.message }

  const ids: SavedQuoteIds = []
  for (const section of sections) {
    const { data: sectionRow, error: sectionError } = await supabase
      .from('quote_sections')
      .insert({
        quote_id:          quoteId,
        name:              section.name,
        order_index:       section.orderIndex,
        override_subtotal: section.overrideSubtotal ?? null,
        exclude_from_total: section.excludeFromTotal ?? false,
      })
      .select('id')
      .single()
    if (sectionError || !sectionRow) return { error: sectionError?.message ?? 'Failed to save section.' }

    let itemIds: string[] = []
    if (section.items.length > 0) {
      const { data: itemRows, error: itemsError } = await supabase
        .from('quote_line_items')
        .insert(
          section.items.map((item) => ({
            section_id:  sectionRow.id,
            description: item.description,
            qty:         item.qty,
            unit:        item.unit,
            rate:        item.rate,
            order_index: item.orderIndex,
          }))
        )
        .select('id, order_index')
      if (itemsError || !itemRows) return { error: itemsError?.message ?? 'Failed to save line items.' }
      // Map back by order_index rather than trusting RETURNING row order.
      const idByOrder = new Map(itemRows.map((r) => [r.order_index, r.id]))
      itemIds = section.items.map((item) => idByOrder.get(item.orderIndex) ?? '')
    }
    ids.push({ id: sectionRow.id, itemIds })
  }

  return { ids }
}

export async function saveQuote(
  formData: FormData
): Promise<{ error: string } | { id: string; sectionIds: SavedQuoteIds }> {
  const profile = await requireAuth()
  if (profile.role !== 'admin' && profile.role !== 'supervisor') {
    return { error: 'Only admins and supervisors can save quotes.' }
  }

  const id          = formData.get('id') as string | null
  const siteId      = (formData.get('site_id') as string | null) || null
  const stageId     = (formData.get('stage_id') as string | null) || null
  const reference   = ((formData.get('reference') as string) ?? '').trim()
  const description = ((formData.get('description') as string) ?? '').trim()
  const status      = formData.get('status') as string
  const rawSections = formData.get('sections') as string
  const notes       = ((formData.get('notes') as string) ?? '').trim()

  const rawOverrideTotal = (formData.get('override_total') as string) ?? ''
  const parsedOverrideTotal = rawOverrideTotal === '' ? null : parseFloat(rawOverrideTotal)
  const overrideTotal = parsedOverrideTotal === null || isNaN(parsedOverrideTotal) ? null : parsedOverrideTotal

  const hideTotal = (formData.get('hide_total') as string) === 'true'

  let customTotals: { label: string; amount: number }[] = []
  try {
    const rawCustomTotals = JSON.parse((formData.get('custom_totals') as string) || '[]')
    if (Array.isArray(rawCustomTotals)) {
      customTotals = rawCustomTotals
        .map((t) => ({ label: String(t?.label ?? ''), amount: Number(t?.amount) || 0 }))
    }
  } catch {
    return { error: 'Invalid custom total data.' }
  }

  let sections: SavedSection[]
  try {
    sections = JSON.parse(rawSections || '[]')
  } catch {
    return { error: 'Invalid section data.' }
  }

  const supabase = await createClient()

  if (id) {
    const { data: updated, error } = await supabase
      .from('quotes')
      .update({
        site_id:       siteId,
        stage_id:      stageId,
        reference,
        description,
        status,
        notes,
        override_total: overrideTotal,
        hide_total:     hideTotal,
        custom_totals:  customTotals,
        updated_at:    new Date().toISOString(),
      })
      .eq('id', id)
      .select('id')
    if (error) return { error: error.message }
    // RLS / a deleted quote makes the update match zero rows without an
    // error — treat that as a failure rather than carrying on to replace
    // the sections.
    if (!updated || updated.length === 0) {
      return { error: 'The quote could not be saved — it may have been deleted, or you no longer have permission to edit it.' }
    }

    const replaced = await replaceSections(supabase, id, sections)
    if ('error' in replaced) return replaced

    revalidatePath('/quotes')
    return { id, sectionIds: replaced.ids }
  }

  const { data, error } = await supabase
    .from('quotes')
    .insert({
      site_id:        siteId,
      stage_id:       stageId,
      reference,
      description,
      status,
      notes,
      override_total: overrideTotal,
      hide_total:     hideTotal,
      custom_totals:  customTotals,
      created_by:     profile.id,
    })
    .select('id')
    .single()

  if (error) return { error: error.message }

  const replaced = await replaceSections(supabase, data.id, sections)
  if ('error' in replaced) return replaced

  revalidatePath('/quotes')
  return { id: data.id, sectionIds: replaced.ids }
}

// ── Reorder ──────────────────────────────────────────────────────────────────
// Lightweight, targeted order_index updates for drag-and-drop reordering —
// separate from saveQuote's full delete-and-reinsert so a reorder doesn't
// require (or wait on) a full quote save. Only ever called for
// sections/items that already have a DB id (i.e. the quote has been saved
// at least once) — see QuotesView.tsx.

// `excludeFromTotal` reflects which side of the builder's total divider the
// section was dropped on.
export async function reorderQuoteSections(
  updates: { id: string; orderIndex: number; excludeFromTotal: boolean }[]
): Promise<{ error: string } | null> {
  const profile = await requireAuth()
  if (profile.role !== 'admin' && profile.role !== 'supervisor') {
    return { error: 'Only admins and supervisors can reorder quotes.' }
  }
  if (updates.length === 0) return null

  const supabase = await createClient()
  const results = await Promise.all(
    updates.map((u) => supabase
      .from('quote_sections')
      .update({ order_index: u.orderIndex, exclude_from_total: u.excludeFromTotal })
      .eq('id', u.id))
  )
  const failed = results.find((r) => r.error)
  if (failed?.error) return { error: failed.error.message }

  revalidatePath('/quotes')
  return null
}

// `sectionId` is set when the item was dragged into a different section.
export async function reorderQuoteLineItems(
  updates: { id: string; orderIndex: number; sectionId?: string }[]
): Promise<{ error: string } | null> {
  const profile = await requireAuth()
  if (profile.role !== 'admin' && profile.role !== 'supervisor') {
    return { error: 'Only admins and supervisors can reorder quotes.' }
  }
  if (updates.length === 0) return null

  const supabase = await createClient()
  const results = await Promise.all(
    updates.map((u) => supabase
      .from('quote_line_items')
      .update({ order_index: u.orderIndex, ...(u.sectionId ? { section_id: u.sectionId } : {}) })
      .eq('id', u.id))
  )
  const failed = results.find((r) => r.error)
  if (failed?.error) return { error: failed.error.message }

  revalidatePath('/quotes')
  return null
}

export async function deleteQuote(
  formData: FormData
): Promise<{ error: string } | null> {
  const profile = await requireAuth()
  if (profile.role !== 'admin') {
    return { error: 'Only admins can delete quotes.' }
  }

  const id = formData.get('id') as string
  const supabase = await createClient()
  const { error } = await supabase.from('quotes').delete().eq('id', id)
  if (error) return { error: error.message }

  revalidatePath('/quotes')
  return null
}

// ── Stages for site (used by conversion modal) ──────────────────────────────

export async function getStagesForSite(
  siteId: string
): Promise<{ id: string; name: string }[]> {
  await requireAuth()
  const supabase = await createClient()
  const { data } = await supabase
    .from('stages')
    .select('id, name')
    .eq('site_id', siteId)
    .order('order')
  return data ?? []
}

// ── Convert quote to extra job ──────────────────────────────────────────────

export async function convertQuoteToExtraJob(
  formData: FormData
): Promise<
  | { error: string }
  | { extraJobId: string; siteId: string; stageId: string; stageName: string }
> {
  const profile = await requireAuth()
  if (profile.role !== 'admin' && profile.role !== 'supervisor') {
    return { error: 'Only admins and supervisors can convert quotes.' }
  }

  const quoteId = formData.get('quote_id') as string
  const stageId = formData.get('stage_id') as string
  const siteId  = formData.get('site_id') as string
  const includeOptional = formData.get('include_optional') === 'true'

  if (!quoteId || !stageId || !siteId) {
    return { error: 'Missing required fields.' }
  }

  const supabase = await createClient()

  const { data: quote, error: quoteError } = await supabase
    .from('quotes')
    .select('description, reference, quote_sections(name, order_index, exclude_from_total, quote_line_items(description, qty, unit, rate, order_index))')
    .eq('id', quoteId)
    .single()

  if (quoteError || !quote) return { error: 'Quote not found.' }

  const { data: stage } = await supabase
    .from('stages')
    .select('name')
    .eq('id', stageId)
    .single()

  const stageName = stage?.name ?? ''

  const title = [quote.reference, quote.description].filter(Boolean).join(' — ') || 'Converted quote'

  const { data: job, error: jobError } = await supabase
    .from('extra_jobs')
    .insert({
      stage_id:        stageId,
      title,
      description:     quote.description || null,
      source_quote_id: quoteId,
      status:          'not_started',
    })
    .select('id')
    .single()

  if (jobError || !job) return { error: jobError?.message ?? 'Failed to create extra job.' }

  // Every included section is copied with its name and lines (qty, unit and
  // rate as the line's price), in the quote's order. Optional sections (below
  // the total) are only copied when "Include optional sections" was ticked,
  // after the included ones. Section subtotal / total overrides aren't
  // carried over — the extra job's total is always the sum of its lines.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sections = ((quote.quote_sections as any[]) ?? [])
    .filter((s) => includeOptional || !s.exclude_from_total)
    .sort((a, b) => Number(!!a.exclude_from_total) - Number(!!b.exclude_from_total) || a.order_index - b.order_index)

  for (const [sectionIdx, section] of sections.entries()) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const lineItems: any[] = ((section.quote_line_items as any[]) ?? [])
      .slice()
      .sort((a, b) => a.order_index - b.order_index)
    if (lineItems.length === 0) continue

    const { data: newSection, error: sectionError } = await supabase
      .from('extra_job_sections')
      .insert({ extra_job_id: job.id, name: section.name ?? '', sort_order: sectionIdx })
      .select('id')
      .single()
    if (sectionError || !newSection) return { error: sectionError?.message ?? 'Failed to copy the quote sections.' }

    const items = lineItems.map((item, i) => ({
      extra_job_id: job.id,
      section_id:   newSection.id,
      description:  item.description || '',
      unit:         item.unit || 'hr',
      quantity:     item.qty ?? 0,
      unit_price:   item.rate != null ? item.rate : null,
      item_type:    'line',
      sort_order:   i,
    }))

    const { error: itemsError } = await supabase
      .from('extra_job_quote_items')
      .insert(items)

    if (itemsError) return { error: itemsError.message }
  }

  revalidatePath('/quotes')
  revalidatePath(`/sites/${siteId}/stages/${stageId}`)
  revalidateTag('stages')

  return { extraJobId: job.id, siteId, stageId, stageName }
}
