'use server'

import { requireAuth } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath, revalidateTag } from 'next/cache'

type SavedSectionItem = {
  id?: string
  description: string
  qty: number
  unit: string
  rate: number
}

type SavedSection = {
  id?: string
  name: string
  items: SavedSectionItem[]
  overrideSubtotal?: number | null
  excludeFromTotal?: boolean
}

// DB ids from a save, in the same order as the sections/items sent. Existing
// rows keep their ids; new rows get theirs here, and the client swaps them in
// so drag-and-drop reorders can target them.
export type SavedQuoteIds = { id: string; itemIds: string[] }[]

export type SaveQuoteResult =
  | { error: string; conflict?: boolean }
  | { id: string; sectionIds: SavedQuoteIds; updatedAt: string }

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

// Saves through save_quote (supabase/migration_quote_save.sql): the quote,
// its sections and line items in one transaction. Existing rows are updated
// in place by id, new ones inserted, removed ones deleted, and the save is
// refused if someone else saved the quote since `expected_updated_at` (the
// quotes.updated_at the page loaded, passed back as the exact string).
export async function saveQuote(formData: FormData): Promise<SaveQuoteResult> {
  const profile = await requireAuth()
  if (profile.role !== 'admin' && profile.role !== 'supervisor') {
    return { error: 'Only admins and supervisors can save quotes.' }
  }

  const id                = (formData.get('id') as string | null) || null
  const expectedUpdatedAt = (formData.get('expected_updated_at') as string | null) || null
  const status            = (formData.get('status') as string) || 'draft'

  if (id && !expectedUpdatedAt) {
    return { error: 'This quote is missing its version — reload the page and try again.' }
  }

  const rawOverrideTotal = (formData.get('override_total') as string) ?? ''
  const parsedOverrideTotal = rawOverrideTotal === '' ? null : parseFloat(rawOverrideTotal)
  if (parsedOverrideTotal !== null && !Number.isFinite(parsedOverrideTotal)) {
    return { error: 'The total override is not a valid number.' }
  }

  let customTotals: { label: string; amount: number }[] = []
  try {
    const rawCustomTotals = JSON.parse((formData.get('custom_totals') as string) || '[]')
    if (!Array.isArray(rawCustomTotals)) return { error: 'Invalid custom total data.' }
    customTotals = rawCustomTotals.map((t) => ({ label: String(t?.label ?? ''), amount: Number(t?.amount) || 0 }))
  } catch {
    return { error: 'Invalid custom total data.' }
  }

  let sections: SavedSection[]
  try {
    sections = JSON.parse((formData.get('sections') as string) || '[]')
  } catch {
    return { error: 'Invalid section data.' }
  }
  if (!Array.isArray(sections)) return { error: 'Invalid section data.' }

  // Never save a blank or invalid qty/rate as $0 — refuse with the line named.
  const payloadSections = []
  for (const [sIdx, section] of sections.entries()) {
    const items = []
    for (const [iIdx, item] of (section.items ?? []).entries()) {
      if (!isFiniteNumber(item.qty) || !isFiniteNumber(item.rate)) {
        return { error: `Section ${sIdx + 1}, line ${iIdx + 1} has an invalid qty or rate.` }
      }
      items.push({
        id:          item.id || null,
        description: item.description ?? '',
        qty:         item.qty,
        unit:        item.unit ?? '',
        rate:        item.rate,
      })
    }
    const override = section.overrideSubtotal
    if (override != null && !isFiniteNumber(override)) {
      return { error: `Section ${sIdx + 1} has an invalid subtotal override.` }
    }
    payloadSections.push({
      id:                 section.id || null,
      name:               section.name ?? '',
      override_subtotal:  override ?? null,
      exclude_from_total: !!section.excludeFromTotal,
      items,
    })
  }

  const supabase = await createClient()
  const { data, error } = await supabase.rpc('save_quote', {
    p_quote_id:            id,
    p_expected_updated_at: id ? expectedUpdatedAt : null,
    p_quote: {
      site_id:        (formData.get('site_id') as string | null) || null,
      stage_id:       (formData.get('stage_id') as string | null) || null,
      reference:      ((formData.get('reference') as string) ?? '').trim(),
      description:    ((formData.get('description') as string) ?? '').trim(),
      status,
      notes:          ((formData.get('notes') as string) ?? '').trim(),
      override_total: parsedOverrideTotal,
      hide_total:     (formData.get('hide_total') as string) === 'true',
      custom_totals:  customTotals,
    },
    p_sections: payloadSections,
  })

  if (error) {
    if (error.code === '40001') {
      return { error: 'Someone else saved this quote since you opened it.', conflict: true }
    }
    if (error.code === 'PGRST202' || error.code === '42883') {
      return { error: `Quote saving is not set up in the database yet (save_quote). ${error.message}` }
    }
    return { error: error.message }
  }

  const result = data as { id?: string; updated_at?: string; sections?: { id: string; item_ids: string[] }[] } | null
  if (!result?.id || !result.updated_at || !Array.isArray(result.sections) || result.sections.length !== payloadSections.length) {
    return { error: 'The save could not be confirmed. Reload the page to check what was saved.' }
  }

  revalidatePath('/quotes')
  return {
    id: result.id,
    updatedAt: result.updated_at,
    sectionIds: result.sections.map((s) => ({ id: s.id, itemIds: s.item_ids ?? [] })),
  }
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
  const { data: deleted, error } = await supabase.from('quotes').delete().eq('id', id).select('id')
  if (error) return { error: error.message }
  // RLS makes a blocked delete match zero rows without an error.
  if (!deleted || deleted.length === 0) {
    return { error: 'The quote was not deleted — it may already be gone, or you do not have permission to delete it.' }
  }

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
