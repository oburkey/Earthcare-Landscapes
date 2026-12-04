// Server side of the background photo upload queue (lib/photoQueue/queue.ts),
// called from the route handlers in app/api/photo-queue/. Route handlers
// rather than server actions on purpose: the browser runs server actions one
// at a time through the router, so background uploads would hold up the
// user's own page changes. Plain fetches don't.
//
//   1. presignPhotoUpload — checks the user can add photos to the lot / extra
//      job / incident, then returns a 5-minute presigned PUT URL for ONE
//      exact R2 key. The browser uploads straight to R2 (not via Vercel).
//   2. confirmPhotoUpload — checks the object really is in R2, then inserts
//      the same DB row the old server-action upload did. Idempotent: a retry
//      after a lost response finds the existing row instead of adding a
//      second one.
//
// R2 paths are unchanged: lot-photos/{lotId}/{uuid}.jpg,
// extra-job-photos/{extraJobId}/{uuid}.jpg, incident-photos/{incidentId}/{uuid}.jpg.
//
// These never redirect to /login (unlike requireAuth) — they run in the
// background, so a signed-out user just gets a retryable error and the
// photos stay queued on the device until they sign back in.
//
// Server-only: imports the R2 credentials helper.

import { revalidatePath, revalidateTag } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { getR2PresignedPutUrl, headR2Object, deleteFromR2 } from '@/lib/r2'
import { PHOTO_CATEGORIES } from '@/lib/lotStatus'
import {
  MAX_PHOTO_BYTES,
  type ConfirmResult,
  type PhotoMeta,
  type PhotoTarget,
  type PresignResult,
} from './types'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STAFF_ROLES = ['worker', 'leading_hand', 'supervisor', 'admin']
const INCIDENT_ROLES = ['leading_hand', 'supervisor', 'admin'] // same as incident_photos insert RLS
const PRESIGN_SECONDS = 300

type Supabase = Awaited<ReturnType<typeof createClient>>

type Resolved = {
  table: 'lot_photos' | 'extra_job_photos' | 'incident_photos'
  key: string
  revalidate: () => void
  row: (userId: string, meta: PhotoMeta) => Record<string, unknown>
}

type Fail = { ok: false; error: string; permanent: boolean }

async function getSession(supabase: Supabase): Promise<{ id: string; role: string } | Fail> {
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Signed out — sign in again to finish uploading', permanent: false }
  const { data: profile } = await supabase.from('profiles').select('id, role').eq('id', user.id).single()
  if (!profile) return { ok: false, error: 'Signed out — sign in again to finish uploading', permanent: false }
  return { id: profile.id as string, role: profile.role as string }
}

function stageSite(stages: unknown): string | null {
  const s = Array.isArray(stages) ? stages[0] : stages
  return (s as { site_id?: string } | null)?.site_id ?? null
}

// Checks access to the target and works out its R2 key. Uses the session
// client, so a row the user can't see under RLS comes back as "not found".
async function resolveTarget(
  supabase: Supabase,
  role: string,
  target: PhotoTarget,
  uploadId: string,
): Promise<Resolved | Fail> {
  if (!UUID_RE.test(uploadId) || !UUID_RE.test(target.id)) {
    return { ok: false, error: 'Invalid upload', permanent: true }
  }

  if (target.kind === 'lot') {
    if (!STAFF_ROLES.includes(role)) return { ok: false, error: 'You can’t add photos to lots', permanent: true }
    const { data, error } = await supabase
      .from('lots').select('id, stage_id, stages!inner(site_id)').eq('id', target.id).maybeSingle()
    if (error) return { ok: false, error: error.message, permanent: false }
    if (!data) return { ok: false, error: 'Lot not found (it may have been deleted)', permanent: true }
    const stageId = data.stage_id as string
    const siteId = stageSite(data.stages)
    return {
      table: 'lot_photos',
      key: `lot-photos/${target.id}/${uploadId}.jpg`,
      revalidate: () => {
        revalidatePath(`/sites/${siteId}/stages/${stageId}/lots/${target.id}`)
        revalidatePath(`/sites/${siteId}/stages/${stageId}`)
        revalidateTag('stages')
      },
      row: (userId, meta) => ({
        lot_id: target.id,
        photo_type: meta.photoType,
        photo_category: meta.photoCategory,
        notes: meta.notes,
        uploaded_by: userId,
      }),
    }
  }

  if (target.kind === 'extra_job') {
    if (!STAFF_ROLES.includes(role)) return { ok: false, error: 'You can’t add photos to extra jobs', permanent: true }
    const { data, error } = await supabase
      .from('extra_jobs').select('id, stage_id, stages!inner(site_id)').eq('id', target.id).maybeSingle()
    if (error) return { ok: false, error: error.message, permanent: false }
    if (!data) return { ok: false, error: 'Extra job not found (it may have been deleted)', permanent: true }
    const stageId = data.stage_id as string
    const siteId = stageSite(data.stages)
    return {
      table: 'extra_job_photos',
      key: `extra-job-photos/${target.id}/${uploadId}.jpg`,
      revalidate: () => revalidatePath(`/sites/${siteId}/stages/${stageId}/extra-jobs/${target.id}`),
      row: (userId, meta) => ({
        extra_job_id: target.id,
        photo_type: meta.photoType,
        photo_category: meta.photoCategory,
        notes: meta.notes,
        uploaded_by: userId,
      }),
    }
  }

  if (target.kind === 'incident') {
    if (!INCIDENT_ROLES.includes(role)) return { ok: false, error: 'You can’t add photos to incidents', permanent: true }
    const { data, error } = await supabase.from('incidents').select('id').eq('id', target.id).maybeSingle()
    if (error) return { ok: false, error: error.message, permanent: false }
    if (!data) return { ok: false, error: 'Incident not found (it may have been deleted)', permanent: true }
    return {
      table: 'incident_photos',
      key: `incident-photos/${target.id}/${uploadId}.jpg`,
      revalidate: () => revalidatePath('/safety'),
      row: (userId) => ({ incident_id: target.id, uploaded_by: userId }),
    }
  }

  return { ok: false, error: 'Unknown photo target', permanent: true }
}

function validateMeta(target: PhotoTarget, meta: PhotoMeta): string | null {
  if (target.kind === 'incident') return null
  if (!meta.photoType || !['before', 'during', 'after'].includes(meta.photoType)) return 'Invalid photo type'
  if (meta.photoCategory && !(PHOTO_CATEGORIES as readonly string[]).includes(meta.photoCategory)) return 'Invalid photo category'
  return null
}

export async function presignPhotoUpload(input: {
  target: PhotoTarget
  uploadId: string
  contentType: string
  size: number
}): Promise<PresignResult> {
  try {
    if (!input.contentType?.startsWith('image/')) return { ok: false, error: 'File must be an image', permanent: true }
    if (!(input.size > 0)) return { ok: false, error: 'File is empty', permanent: true }
    if (input.size > MAX_PHOTO_BYTES) return { ok: false, error: 'Photo too large (max 10 MB)', permanent: true }

    const supabase = await createClient()
    const session = await getSession(supabase)
    if ('ok' in session) return session
    const resolved = await resolveTarget(supabase, session.role, input.target, input.uploadId)
    if ('ok' in resolved) return resolved

    const url = await getR2PresignedPutUrl(resolved.key, input.contentType, PRESIGN_SECONDS)
    return { ok: true, url, key: resolved.key }
  } catch (e) {
    console.error('[photoQueue] presign failed', e)
    return { ok: false, error: e instanceof Error ? e.message : 'Could not start upload', permanent: false }
  }
}

export async function confirmPhotoUpload(input: {
  target: PhotoTarget
  uploadId: string
  meta: PhotoMeta
}): Promise<ConfirmResult> {
  try {
    const metaError = validateMeta(input.target, input.meta)
    if (metaError) return { ok: false, error: metaError, permanent: true }

    const supabase = await createClient()
    const session = await getSession(supabase)
    if ('ok' in session) return session
    const resolved = await resolveTarget(supabase, session.role, input.target, input.uploadId)
    if ('ok' in resolved) return resolved

    // Already saved (an earlier confirm whose response was lost)?
    const { data: existing, error: existingError } = await supabase
      .from(resolved.table).select('id').eq('storage_path', resolved.key).limit(1)
    if (existingError) return { ok: false, error: existingError.message, permanent: false }
    if (existing && existing.length > 0) return { ok: true, storagePath: resolved.key }

    const head = await headR2Object(resolved.key)
    if (!head) return { ok: false, error: 'Upload didn’t reach storage — retrying', permanent: false, reupload: true }
    if (head.size > MAX_PHOTO_BYTES) {
      await deleteFromR2(resolved.key).catch(() => null)
      return { ok: false, error: 'Photo too large (max 10 MB)', permanent: true }
    }

    const { data: inserted, error: insertError } = await supabase
      .from(resolved.table)
      .insert({ ...resolved.row(session.id, input.meta), storage_path: resolved.key })
      .select('id')
    if (insertError || !inserted || inserted.length === 0) {
      console.error('[photoQueue] insert failed', { key: resolved.key, insertError })
      // 42501 = RLS refused the insert: retrying won't help.
      const permanent = insertError?.code === '42501'
      return { ok: false, error: insertError?.message ?? 'Photo could not be saved', permanent }
    }

    resolved.revalidate()
    return { ok: true, storagePath: resolved.key }
  } catch (e) {
    console.error('[photoQueue] confirm failed', e)
    return { ok: false, error: e instanceof Error ? e.message : 'Could not save photo', permanent: false }
  }
}
