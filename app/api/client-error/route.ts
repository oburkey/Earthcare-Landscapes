import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'

// Receives errors that reached the "Something went wrong" screen
// (app/_components/ErrorScreen.tsx) and writes them to the server logs
// (Vercel → Logs, search "[client-error]"), with who hit it and where.
// Replies whether the viewer may see the error details on screen (admins only).

const MAX = { message: 1000, name: 100, digest: 100, stack: 4000, url: 500, userAgent: 300, boundary: 20 }

function clip(v: unknown, max: number): string | null {
  if (typeof v !== 'string' || v === '') return null
  return v.length > max ? `${v.slice(0, max)}…` : v
}

export async function POST(request: NextRequest) {
  let body: Record<string, unknown> = {}
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ showDetails: false }, { status: 400 })
  }

  let userId: string | null = null
  let role: string | null = null
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (user) {
      userId = user.id
      const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
      role = (profile?.role as string | undefined) ?? null
    }
  } catch {
    // Still log the error even if the session lookup fails.
  }

  console.error('[client-error]', JSON.stringify({
    boundary:  clip(body.boundary, MAX.boundary),
    name:      clip(body.name, MAX.name),
    message:   clip(body.message, MAX.message),
    digest:    clip(body.digest, MAX.digest),
    url:       clip(body.url, MAX.url),
    userAgent: clip(request.headers.get('user-agent'), MAX.userAgent),
    userId,
    role,
    stack:     clip(body.stack, MAX.stack),
  }))

  return NextResponse.json({ showDetails: role === 'admin' }, { headers: { 'Cache-Control': 'no-store' } })
}
