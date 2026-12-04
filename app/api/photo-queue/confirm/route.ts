import { NextResponse, type NextRequest } from 'next/server'
import { confirmPhotoUpload } from '@/lib/photoQueue/server'

// Background photo queue, step 2: check the file is in R2, then add the DB row.
export async function POST(request: NextRequest) {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request', permanent: true })
  }
  const b = body as Parameters<typeof confirmPhotoUpload>[0]
  if (!b?.target?.kind || !b.target.id || typeof b.uploadId !== 'string') {
    return NextResponse.json({ ok: false, error: 'Invalid request', permanent: true })
  }
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const result = await confirmPhotoUpload({
    target: { kind: b.target.kind, id: String(b.target.id) },
    uploadId: b.uploadId,
    meta: {
      photoType: str(b.meta?.photoType),
      photoCategory: str(b.meta?.photoCategory),
      notes: str(b.meta?.notes),
    },
  })
  return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } })
}
