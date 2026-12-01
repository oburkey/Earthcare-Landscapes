'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAuth } from '@/lib/auth'
import { revalidatePath, revalidateTag } from 'next/cache'
import { uploadToR2 } from '@/lib/r2'
import { findLotsByNumber, formatNewLotNumber, type MatchableLot } from './bulkSitePlanParser'

// Matching pool is scoped to a single stage — the bulk upload panel lives
// inside BulkUpdateLotsButton on the stage page, one stage at a time.
export async function getLotsForBulkMatch(stageId: string): Promise<MatchableLot[]> {
  const profile = await requireAuth()
  if (profile.role !== 'admin') return []

  const supabase = await createClient()
  const { data, error } = await supabase
    .from('lots')
    .select('id, lot_number, home_design, stages!inner(id, name, sites!inner(id, name))')
    .eq('stage_id', stageId)
    .order('lot_number')

  if (error || !data) return []

  return data.map((lot) => {
    const stage = Array.isArray(lot.stages) ? lot.stages[0] : lot.stages as { id: string; name: string; sites: unknown }
    const site = Array.isArray(stage.sites) ? stage.sites[0] : stage.sites as { id: string; name: string }
    return {
      id:         lot.id,
      lotNumber:  lot.lot_number,
      siteId:     site.id,
      siteName:   site.name,
      stageId:    stage.id,
      stageName:  stage.name,
      homeDesign: lot.home_design ?? null,
    }
  })
}

const ACCEPTED_EXTENSIONS = ['pdf', 'jpg', 'jpeg', 'png', 'heic', 'heif']

// Mirrors the extension-first validation used for the single-file lot
// document uploader — File.type is unreliable across devices (notably iOS),
// so the filename extension is the primary signal, not just a fallback.
function isAcceptableFile(file: File): boolean {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  if (ACCEPTED_EXTENSIONS.includes(ext)) return true
  return file.type === 'application/pdf' || file.type.startsWith('image/')
}

function extAndContentType(file: File): { ext: string; contentType: string } {
  const nameExt = file.name.split('.').pop()?.toLowerCase() ?? ''
  if (nameExt === 'pdf' || file.type === 'application/pdf') return { ext: 'pdf', contentType: 'application/pdf' }
  if (nameExt === 'jpg' || nameExt === 'jpeg' || file.type === 'image/jpeg') return { ext: 'jpg', contentType: 'image/jpeg' }
  if (nameExt === 'png' || file.type === 'image/png') return { ext: 'png', contentType: 'image/png' }
  if (nameExt === 'heic' || nameExt === 'heif') return { ext: nameExt, contentType: file.type || 'image/heic' }
  if (ACCEPTED_EXTENSIONS.includes(nameExt)) return { ext: nameExt, contentType: file.type || 'application/octet-stream' }
  return { ext: 'pdf', contentType: 'application/pdf' }
}

// What the client asks for, per lot the file goes to: an existing lot by id,
// or a lot number to create if (after re-checking the DB) it doesn't exist.
export type BulkImportTarget =
  | { lotId: string }
  | { createLotNumber: number }

export type BulkSkip = { item: string; reason: string }

export type BulkImportResult = {
  lotsMatched: string[]   // lot numbers of existing lots that got the plan
  lotsCreated: string[]   // lot numbers of lots created by this import
  plansAttached: number   // lot_documents rows inserted
  homeDesignsUpdated: number
  skipped: BulkSkip[]
}

function emptyResult(skipped: BulkSkip[] = []): BulkImportResult {
  return { lotsMatched: [], lotsCreated: [], plansAttached: 0, homeDesignsUpdated: 0, skipped }
}

type StageLot = { id: string; lotNumber: string }

// One file per call (the client loops — see BulkSitePlanUpload). The file
// is attached to every target lot; combined filenames like "HB_108-109_..."
// send two targets. Each lot gets its own R2 copy, because deleting a lot
// document also deletes its R2 object — a shared key would break the other
// lot's plan.
//
// Form fields: file, site_id, stage_id, targets (JSON BulkImportTarget[]),
// update_home_design ('true'/'false'), home_design.
export async function importBulkSitePlans(formData: FormData): Promise<BulkImportResult> {
  const file = formData.get('file') as File | null
  const filename = file?.name ?? 'file'

  const profile = await requireAuth()
  // Admin only — this covers both attaching plans and creating lots.
  if (profile.role !== 'admin') return emptyResult([{ item: filename, reason: 'only admins can bulk import site plans' }])

  const siteId  = formData.get('site_id') as string | null
  const stageId = formData.get('stage_id') as string | null
  let targets: BulkImportTarget[] = []
  try {
    targets = JSON.parse((formData.get('targets') as string) ?? '[]')
  } catch {
    return emptyResult([{ item: filename, reason: 'invalid request' }])
  }

  if (!file || file.size === 0) return emptyResult([{ item: filename, reason: 'file is empty' }])
  if (!siteId || !stageId || targets.length === 0) return emptyResult([{ item: filename, reason: 'no lot selected' }])
  if (file.size > 20 * 1024 * 1024) return emptyResult([{ item: filename, reason: 'file too large (max 20 MB)' }])
  if (!isAcceptableFile(file)) return emptyResult([{ item: filename, reason: 'file must be a PDF or image' }])

  // Service-role client, not the session-bound one — this action is already
  // fully gated to admin above, so bypassing RLS here just removes it as a
  // possible point of failure for a write that's already been authorized in
  // application code.
  const supabase = createAdminClient()
  const result = emptyResult()

  const updateHomeDesign = formData.get('update_home_design') === 'true'
  const homeDesign = (formData.get('home_design') as string)?.trim() || null

  try {
    // Confirm the stage belongs to this site before creating anything in it.
    const { data: stage, error: stageError } = await supabase
      .from('stages').select('id, site_id').eq('id', stageId).maybeSingle()
    if (stageError || !stage || stage.site_id !== siteId) {
      return emptyResult([{ item: filename, reason: 'stage not found' }])
    }

    // Fresh list of the stage's lots — the authoritative check for "does
    // this lot already exist", so the preview going stale (or two files for
    // the same new lot in one batch) never creates a duplicate.
    const { data: lotRows, error: lotsError } = await supabase
      .from('lots').select('id, lot_number').eq('stage_id', stageId)
    if (lotsError) return emptyResult([{ item: filename, reason: `could not load lots: ${lotsError.message}` }])
    const stageLots: StageLot[] = (lotRows ?? []).map((l) => ({ id: l.id as string, lotNumber: l.lot_number as string }))

    const { ext, contentType } = extAndContentType(file)
    const buffer = Buffer.from(await file.arrayBuffer())
    const documentName = file.name.replace(/\.[^/.]+$/, '')
    const doneLotIds = new Set<string>()

    for (const target of targets) {
      // ── Resolve the target to a lot (existing or newly created) ──
      let lot: StageLot | null = null
      let created = false

      if ('lotId' in target) {
        lot = stageLots.find((l) => l.id === target.lotId) ?? null
        if (!lot) { result.skipped.push({ item: filename, reason: 'selected lot is not in this stage' }); continue }
      } else {
        const n = Number(target.createLotNumber)
        if (!Number.isInteger(n) || n < 0) { result.skipped.push({ item: filename, reason: 'invalid lot number' }); continue }
        const existing = findLotsByNumber(stageLots, n)
        if (existing.length > 1) {
          result.skipped.push({ item: `Lot ${n}`, reason: `more than one lot ${n} already in this stage` })
          continue
        }
        if (existing.length === 1) {
          lot = existing[0] // already exists (e.g. created by an earlier file) — attach, don't duplicate
        } else {
          const lotNumber = formatNewLotNumber(n, stageLots.map((l) => l.lotNumber))
          // No due date, DB default status (not_started) — same as a lot
          // added by hand with only a number.
          const { data: newLot, error: createError } = await supabase
            .from('lots')
            .insert({
              stage_id:    stageId,
              lot_number:  lotNumber,
              home_design: updateHomeDesign && homeDesign ? homeDesign : null,
              updated_by:  profile.id,
            })
            .select('id, lot_number')
            .single()
          if (createError || !newLot) {
            console.error('[bulkSitePlanActions] lot create failed', { filename, lotNumber, createError })
            result.skipped.push({ item: `Lot ${lotNumber}`, reason: `could not create lot: ${createError?.message ?? 'unknown error'}` })
            continue
          }
          lot = { id: newLot.id as string, lotNumber: newLot.lot_number as string }
          stageLots.push(lot)
          created = true
          result.lotsCreated.push(lot.lotNumber)
          if (updateHomeDesign && homeDesign) result.homeDesignsUpdated++
        }
      }

      if (doneLotIds.has(lot.id)) continue
      doneLotIds.add(lot.id)

      // ── Attach the plan ──
      const key = `lot-documents/${lot.id}/${crypto.randomUUID()}.${ext}`
      try {
        await uploadToR2(key, buffer, contentType)
      } catch (e) {
        console.error('[bulkSitePlanActions] R2 upload failed', { filename, lotId: lot.id, error: e })
        result.skipped.push({ item: `Lot ${lot.lotNumber}`, reason: `plan upload failed${created ? ' (lot was created)' : ''}` })
        continue
      }
      const { error: docError } = await supabase.from('lot_documents').insert({
        lot_id:        lot.id,
        storage_path:  key,
        document_name: documentName,
        document_type: 'site_plan',
        uploaded_by:   profile.id,
      })
      if (docError) {
        console.error('[bulkSitePlanActions] lot_documents insert failed', { filename, lotId: lot.id, docError })
        result.skipped.push({ item: `Lot ${lot.lotNumber}`, reason: `plan not saved: ${docError.message}${created ? ' (lot was created)' : ''}` })
        continue
      }
      result.plansAttached++
      if (!created) result.lotsMatched.push(lot.lotNumber)

      // ── Home design on an existing lot (new lots got it on insert) ──
      if (!created && updateHomeDesign && homeDesign) {
        const { data: hdRows, error: hdError } = await supabase
          .from('lots')
          .update({ home_design: homeDesign, updated_by: profile.id })
          .eq('id', lot.id)
          .select('id')
        if (hdError || !hdRows || hdRows.length === 0) {
          console.error('[bulkSitePlanActions] home design update failed', { filename, lotId: lot.id, hdError })
          result.skipped.push({ item: `Lot ${lot.lotNumber}`, reason: `plan attached, but design not saved: ${hdError?.message ?? 'lot not found'}` })
        } else {
          result.homeDesignsUpdated++
        }
      }

      revalidatePath(`/sites/${siteId}/stages/${stageId}/lots/${lot.id}`)
    }
  } catch (e) {
    console.error('[bulkSitePlanActions] importBulkSitePlans failed', { filename, error: e })
    result.skipped.push({ item: filename, reason: e instanceof Error ? e.message : 'unexpected error during import' })
  }

  if (result.plansAttached > 0 || result.lotsCreated.length > 0) {
    revalidatePath(`/sites/${siteId}/stages/${stageId}`)
    revalidateTag('schedule')
    revalidateTag('stages')
    if (result.lotsCreated.length > 0) revalidateTag('dashboard')
  }

  return result
}
