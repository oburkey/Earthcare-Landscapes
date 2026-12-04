import { NextResponse, type NextRequest } from 'next/server'
import { presignPhotoUpload } from '@/lib/photoQueue/server'

// Background photo queue, step 1: access check + 5-minute presigned PUT URL.
export async function POST(request: NextRequest) {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request', permanent: true })
  }
  const b = body as Parameters<typeof presignPhotoUpload>[0]
  if (!b?.target?.kind || !b.target.id || typeof b.uploadId !== 'string') {
    return NextResponse.json({ ok: false, error: 'Invalid request', permanent: true })
  }
  const result = await presignPhotoUpload({
    target: { kind: b.target.kind, id: String(b.target.id) },
    uploadId: b.uploadId,
    contentType: String(b.contentType ?? ''),
    size: Number(b.size),
  })
  return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } })
}
