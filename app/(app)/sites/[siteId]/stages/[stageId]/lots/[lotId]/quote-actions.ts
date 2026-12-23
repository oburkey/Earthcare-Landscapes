'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAuth } from '@/lib/auth'
import { revalidatePath, revalidateTag } from 'next/cache'
import { getActiveMaterialTypes, computeQuantSheetStockChanges, applyStockDelta } from '@/app/(app)/materials/stock-deduction'
import { flagLotForReview } from '@/lib/lotReview'

export type QuoteItemPayload = {
  template_item_id: string
  item_name: string
  unit: string
  quantity: number | null
  unit_price_snapshot: number | null
}

// Budget quant sheets are retired — existing 'budget' rows stay in the
// database untouched, but the app no longer reads or writes them.
export type QuoteType = 'estimate' | 'final'

export type SaveQuotePayload = {
  lotId: string
  siteId: string
  stageId: string
  quoteType: QuoteType
  status: 'draft' | 'submitted'
  notes: string
  items: QuoteItemPayload[]
  // "Include rear & side irrigation" tick box. Omitted = ticked (true).
  includeRearSideIrrigation?: boolean
}

// { note } = saved, with something worth telling the user (e.g. the Final
// wasn't updated to match the Estimate because it's approved).
export type SaveLotQuoteResult = { error: string } | { note: string } | null

// Stock deduction ignores the rear & side irrigation tick box: it works from
// the real quantity, including one held while the box is unticked.
function withHeldQuantity(row: { item_name: string; quantity: number | null; held_quantity?: number | null }) {
  return { item_name: row.item_name, quantity: row.held_quantity ?? row.quantity }
}

type Supabase = Awaited<ReturnType<typeof createClient>>

// The Estimate's rear & side irrigation tick box was changed: apply the same
// setting to the lot's Final, exactly as if it had been toggled there — zero
// the line and hold its quantity, or restore it. Never touches a Final that
// is approved or invoiced; returns a note to show on the Estimate instead.
async function syncFinalRearIrrigation(
  supabase: Supabase,
  lotId: string,
  include: boolean,
  rearIrrigationIds: Set<string>,
  profileId: string,
): Promise<{ note?: string; error?: string }> {
  const { data: final, error: finalError } = await supabase
    .from('lot_quotes')
    .select('id, status, include_rear_side_irrigation')
    .eq('lot_id', lotId)
    .eq('quote_type', 'final')
    .maybeSingle()
  if (finalError) return { error: finalError.message }
  if (!final || final.include_rear_side_irrigation === include) return {}

  const { data: lot } = await supabase
    .from('lots')
    .select('approved_for_invoicing, invoiced')
    .eq('id', lotId)
    .maybeSingle()
  if (lot?.invoiced) return { note: "Final is invoiced, so it wasn't changed." }
  if (lot?.approved_for_invoicing || final.status === 'approved') return { note: "Final is approved, so it wasn't changed." }

  if (rearIrrigationIds.size > 0) {
    const { data: rows, error: rowsError } = await supabase
      .from('lot_quote_items')
      .select('id, quantity, held_quantity')
      .eq('quote_id', final.id)
      .in('template_item_id', [...rearIrrigationIds])
    if (rowsError) return { error: rowsError.message }

    for (const row of rows ?? []) {
      const update = !include && row.held_quantity == null
        ? { quantity: 0, held_quantity: row.quantity }
        : include && row.held_quantity != null
          ? { quantity: row.held_quantity, held_quantity: null }
          : null
      if (!update) continue
      const { data, error } = await supabase
        .from('lot_quote_items')
        .update(update)
        .eq('id', row.id)
        .select('id')
      if (error) return { error: `Estimate saved, but the Final wasn't updated: ${error.message}` }
      if (!data || data.length === 0) return { error: "Estimate saved, but the Final couldn't be updated (no permission or row missing)." }
    }
  }

  const now = new Date().toISOString()
  const { data: updated, error: updateError } = await supabase
    .from('lot_quotes')
    .update({ include_rear_side_irrigation: include, last_edited_by: profileId, last_edited_at: now })
    .eq('id', final.id)
    .select('id')
  if (updateError) return { error: `Estimate saved, but the Final wasn't updated: ${updateError.message}` }
  if (!updated || updated.length === 0) return { error: "Estimate saved, but the Final couldn't be updated (no permission or row missing)." }

  // A changed Final goes back for review, as any Final save does.
  const { error: flagError } = await flagLotForReview(supabase, lotId, profileId)
  if (flagError) return { error: flagError }
  return {}
}

export async function saveLotQuote(payload: SaveQuotePayload): Promise<SaveLotQuoteResult> {
  const profile = await requireAuth()
  if (profile.role === 'worker' || profile.role === 'client') {
    return { error: 'You do not have permission to save quantity takeoffs.' }
  }

  const { lotId, siteId, stageId, quoteType, status, notes, items } = payload
  let includeRearSideIrrigation = payload.includeRearSideIrrigation !== false

  if (quoteType !== 'estimate' && quoteType !== 'final') {
    return { error: 'Unknown quant sheet type.' }
  }

  // Estimate is admin-only — RLS already enforces this at the DB layer, this
  // is just a clearer error than the raw RLS failure would give.
  if (quoteType === 'estimate' && profile.role !== 'admin') {
    return { error: 'Only admins can edit the estimate quant sheet.' }
  }

  const supabase = await createClient()
  // is_estimated is kept in sync alongside quote_type for now (not dropped —
  // see supabase/migration_budget_quant_sheet.sql), true only for 'estimate'.
  const isEstimated = quoteType === 'estimate'

  // Find existing quote for this lot + type
  const { data: existing } = await supabase
    .from('lot_quotes')
    .select('id, include_rear_side_irrigation')
    .eq('lot_id', lotId)
    .eq('quote_type', quoteType)
    .maybeSingle()

  // A new Final takes the Estimate's rear & side irrigation setting. The
  // Estimate is RLS-hidden from non-admins (who create most Finals), so this
  // one flag is read with the admin client. After creation the Final's tick
  // box is its own.
  if (!existing && quoteType === 'final' && includeRearSideIrrigation) {
    const { data: estimateFlag } = await createAdminClient()
      .from('lot_quotes')
      .select('include_rear_side_irrigation')
      .eq('lot_id', lotId)
      .eq('quote_type', 'estimate')
      .maybeSingle()
    if (estimateFlag?.include_rear_side_irrigation === false) includeRearSideIrrigation = false
  }

  let quoteId: string

  const now = new Date().toISOString()

  if (existing) {
    const { error } = await supabase
      .from('lot_quotes')
      .update({
        status,
        notes: notes || null,
        include_rear_side_irrigation: includeRearSideIrrigation,
        quoted_by: profile.id,
        quoted_at: now,
        last_edited_by: profile.id,
        last_edited_at: now,
      })
      .eq('id', existing.id)
    if (error) return { error: error.message }
    quoteId = existing.id
  } else {
    const { data, error } = await supabase
      .from('lot_quotes')
      .insert({
        lot_id: lotId,
        quote_type: quoteType,
        is_estimated: isEstimated,
        status,
        notes: notes || null,
        include_rear_side_irrigation: includeRearSideIrrigation,
        quoted_by: profile.id,
        quoted_at: now,
        last_edited_by: profile.id,
        last_edited_at: now,
      })
      .select('id')
      .single()
    if (error || !data) return { error: error?.message ?? 'Failed to create quote.' }
    quoteId = data.id
  }

  // For a final quant sheet, snapshot the current (about-to-be-replaced)
  // items first — this is the "old" side of the stock-deduction diff below,
  // and must be captured before the delete wipes it.
  let oldItemsSnapshot: { item_name: string; quantity: number | null }[] = []
  if (quoteType === 'final') {
    const { data } = await supabase
      .from('lot_quote_items')
      .select('item_name, quantity, held_quantity')
      .eq('quote_id', quoteId)
    oldItemsSnapshot = (data ?? []).map(withHeldQuantity)
  }

  // admin_only sections (e.g. Preliminaries) are hidden from the quant sheet
  // form for non-admins, so a non-admin's submitted items never include
  // them. Since saving does a full delete-then-reinsert below, preserve any
  // existing admin_only-section rows that the submitted payload doesn't
  // cover, so a non-admin save can't silently wipe admin-entered data.
  const submittedTemplateItemIds = new Set(items.map((i) => i.template_item_id))
  const { data: existingItems } = await supabase
    .from('lot_quote_items')
    .select('template_item_id, item_name, unit, quantity, held_quantity, unit_price_snapshot, quote_template_items(quote_template_sections(admin_only))')
    .eq('quote_id', quoteId)
  const preservedAdminOnlyItems = (existingItems ?? [])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((row: any) =>
      (row.quote_template_items?.quote_template_sections?.admin_only ?? false)
      && !submittedTemplateItemIds.has(row.template_item_id)
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((row: any) => ({
      template_item_id:    row.template_item_id,
      item_name:           row.item_name,
      unit:                row.unit,
      quantity:            row.quantity,
      held_quantity:       row.held_quantity ?? null,
      unit_price_snapshot: row.unit_price_snapshot,
    }))

  // Template items the "Include rear & side irrigation" tick box controls.
  const { data: rearIrrigationRows, error: rearIrrigationError } = await supabase
    .from('quote_template_items')
    .select('id')
    .eq('is_rear_side_irrigation', true)
  if (rearIrrigationError) return { error: rearIrrigationError.message }
  const rearIrrigationIds = new Set((rearIrrigationRows ?? []).map((r) => r.id as string))

  // Replace all items (delete then insert)
  const { error: deleteError } = await supabase
    .from('lot_quote_items')
    .delete()
    .eq('quote_id', quoteId)
  if (deleteError) return { error: deleteError.message }

  // Unticked: the rear & side irrigation item is saved at quantity 0, so
  // every total (invoices, claim sheets, analytics, exports, quantIssues…)
  // counts it as $0, and its real quantity is held so re-ticking restores it.
  const submittedRows = items
    .filter((i) => i.quantity !== null)
    .map((i) => {
      const held = !includeRearSideIrrigation && rearIrrigationIds.has(i.template_item_id)
      return {
        template_item_id:    i.template_item_id,
        item_name:           i.item_name,
        unit:                i.unit,
        quantity:            held ? 0 : i.quantity,
        held_quantity:       held ? i.quantity : null,
        unit_price_snapshot: i.unit_price_snapshot,
      }
    })

  const toInsert = submittedRows
    .concat(preservedAdminOnlyItems)
    .map((i) => ({ quote_id: quoteId, ...i }))

  if (toInsert.length > 0) {
    const { error: insertError } = await supabase
      .from('lot_quote_items')
      .insert(toInsert)
    if (insertError) return { error: insertError.message }
  }

  // Carry through from Estimate: the first time a Final sheet is
  // created for a lot that already has an Estimate, pre-fill the Earthworks
  // section and the Corner lot toggle (plus whatever items it controls) from
  // that Estimate. Only on creation (not every save) — editing afterwards is
  // free-form — and only items genuinely missing from what was just written,
  // so a value the user already entered on this first save is never touched.
  if (!existing && quoteType === 'final') {
    const { data: estimateQuote } = await supabase
      .from('lot_quotes')
      .select('id')
      .eq('lot_id', lotId)
      .eq('quote_type', 'estimate')
      .maybeSingle()

    if (estimateQuote) {
      const { data: estimateItems } = await supabase
        .from('lot_quote_items')
        .select(`
          template_item_id, item_name, unit, quantity, unit_price_snapshot,
          quote_template_items(auto_calc_formula, quote_template_sections(name))
        `)
        .eq('quote_id', estimateQuote.id)

      const presentTemplateItemIds = new Set(toInsert.map((i) => i.template_item_id))
      const carryOverItems = (estimateItems ?? [])
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((row: any) => {
          if (row.quantity === null || !row.template_item_id) return false
          if (presentTemplateItemIds.has(row.template_item_id)) return false
          const tpl = row.quote_template_items
          const section = tpl?.quote_template_sections
          const formula = tpl?.auto_calc_formula
          return section?.name === 'Earthworks' || formula === 'corner_lot_flag' || formula === 'show_if_corner_lot'
        })
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((row: any) => ({
          quote_id:            quoteId,
          template_item_id:    row.template_item_id,
          item_name:           row.item_name,
          unit:                row.unit,
          quantity:            row.quantity,
          unit_price_snapshot: row.unit_price_snapshot,
        }))

      if (carryOverItems.length > 0) {
        const { error: carryOverError } = await supabase
          .from('lot_quote_items')
          .insert(carryOverItems)
        if (carryOverError) return { error: carryOverError.message }
      }
    }
  }

  // Preliminaries (admin_only sections) must always be present on every
  // quant sheet, regardless of who saved it — a non-admin's payload never
  // includes them (the section is hidden from their form), and even an
  // admin's very first save of a brand-new quote has nothing to "preserve"
  // yet. Add any active admin_only template item missing from what was just
  // written, defaulted to qty 1 at the current template rate. Never touches
  // rows that already exist — this only fills genuine gaps.
  {
    const presentTemplateItemIds = new Set(toInsert.map((i) => i.template_item_id))
    const { data: adminOnlyTemplateItems } = await supabase
      .from('quote_template_items')
      .select('id, name, unit, unit_price, quote_template_sections!inner(admin_only, is_active)')
      .eq('is_active', true)
      .eq('quote_template_sections.admin_only', true)
      .eq('quote_template_sections.is_active', true)

    const missingPrelimItems = (adminOnlyTemplateItems ?? [])
      .filter((item) => !presentTemplateItemIds.has(item.id))

    if (missingPrelimItems.length > 0) {
      const { error: prelimError } = await supabase
        .from('lot_quote_items')
        .insert(missingPrelimItems.map((item) => ({
          quote_id:            quoteId,
          template_item_id:    item.id,
          item_name:           item.name,
          unit:                item.unit,
          quantity:            1,
          unit_price_snapshot: item.unit_price,
        })))
      if (prelimError) return { error: prelimError.message }
    }
  }

  // Sync the persistent lots.is_corner flag from the quant sheet's "Corner
  // lot" toggle (quote_template_items.auto_calc_formula = 'corner_lot_flag')
  // — whichever quote type was just saved. Replaces the old manual "Is
  // corner lot" checkbox on the Edit Lot form; this toggle is now the single
  // source of truth, kept in sync automatically on every save. Best-effort —
  // never blocks the quant sheet save itself if it fails.
  try {
    const { data: cornerTemplateItem } = await supabase
      .from('quote_template_items')
      .select('id')
      .eq('auto_calc_formula', 'corner_lot_flag')
      .maybeSingle()

    if (cornerTemplateItem) {
      const cornerItem = items.find((i) => i.template_item_id === cornerTemplateItem.id)
      const isCorner = cornerItem?.quantity === 1
      const { error: cornerError } = await supabase
        .from('lots')
        .update({ is_corner: isCorner, updated_by: profile.id })
        .eq('id', lotId)
      if (cornerError) {
        console.error('[lots/quote-actions] is_corner sync failed (non-blocking):', cornerError)
      }
    }
  } catch (err) {
    console.error('[lots/quote-actions] is_corner sync failed (non-blocking):', err)
  }

  // When saving an estimate, auto-copy fine grading values to the final quote
  // if the final quote doesn't already have that item entered.
  if (quoteType === 'estimate') {
    const fineGradingItems = items.filter(
      (i) => i.quantity != null && i.item_name.toLowerCase().includes('fine grading')
    )
    if (fineGradingItems.length > 0) {
      const { data: finalQuote } = await supabase
        .from('lot_quotes')
        .select('id, lot_quote_items(template_item_id, quantity)')
        .eq('lot_id', lotId)
        .eq('quote_type', 'final')
        .maybeSingle()

      if (finalQuote) {
        const existingIds = new Set(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ((finalQuote.lot_quote_items as any[]) ?? [])
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .filter((qi: any) => qi.quantity != null)
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .map((qi: any) => qi.template_item_id)
        )
        const toCarry = fineGradingItems.filter((i) => !existingIds.has(i.template_item_id))
        if (toCarry.length > 0) {
          await supabase.from('lot_quote_items').insert(
            toCarry.map((i) => ({
              quote_id:            finalQuote.id,
              template_item_id:    i.template_item_id,
              item_name:           i.item_name,
              unit:                i.unit,
              quantity:            i.quantity,
              unit_price_snapshot: i.unit_price_snapshot,
            }))
          )
        }
      }
    }
  }

  // Estimate's rear & side irrigation tick box changed in this save — apply
  // it to the Final too. Only on a change, so the Final's own setting (if
  // someone changed it separately) survives ordinary Estimate edits.
  let note: string | undefined
  let syncError: string | undefined
  if (quoteType === 'estimate') {
    const previous = existing ? existing.include_rear_side_irrigation !== false : true
    if (previous !== includeRearSideIrrigation) {
      const sync = await syncFinalRearIrrigation(supabase, lotId, includeRearSideIrrigation, rearIrrigationIds, profile.id)
      // The Estimate itself is saved — report after revalidating below.
      syncError = sync.error
      note = sync.note
    }
  }

  // Saving a final quant sheet flags the lot for admin review — unless the lot
  // is already approved for invoicing, where re-flagging would leave both
  // Pending review and Approved ticked. One statement, so it can't race an
  // Approve click.
  if (quoteType === 'final') {
    const { error: flagError } = await flagLotForReview(supabase, lotId, profile.id)
    if (flagError) return { error: flagError }
  }

  // Final quant sheet -> site stock deduction. Only deducts the DIFFERENCE
  // from the previous save (oldItemsSnapshot captured above), so re-saving
  // the same quant sheet repeatedly doesn't double-deduct. Never blocks the
  // quant sheet save itself — any failure here is logged and swallowed.
  if (quoteType === 'final') {
    try {
      const materialTypes = await getActiveMaterialTypes(supabase)
      const { data: newItems } = await supabase
        .from('lot_quote_items')
        .select('item_name, quantity, held_quantity')
        .eq('quote_id', quoteId)
      const stockChanges = computeQuantSheetStockChanges(materialTypes, oldItemsSnapshot, (newItems ?? []).map(withHeldQuantity))

      if (stockChanges.size > 0) {
        const { data: lotRow } = await supabase
          .from('lots')
          .select('lot_number')
          .eq('id', lotId)
          .single()

        for (const [materialTypeId, quantityChange] of stockChanges) {
          await applyStockDelta({
            siteId, materialTypeId, quantityChange,
            source: 'quant_deduction',
            updatedBy: profile.id,
            lotNumber: lotRow?.lot_number ?? null,
          })
        }
      }
    } catch (err) {
      console.error('[lots/quote-actions] saveLotQuote stock deduction failed (non-blocking):', err)
    }
  }

  revalidatePath(`/sites/${siteId}/stages/${stageId}/lots/${lotId}`)
  revalidatePath(`/sites/${siteId}/stages/${stageId}`)
  revalidatePath('/materials')
  revalidateTag('stages')
  if (syncError) return { error: syncError }
  return note ? { note } : null
}
