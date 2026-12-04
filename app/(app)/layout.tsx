import { requireAuth } from '@/lib/auth'
import type { Role } from '@/types/database'
import AppNav from './AppNav'
import PhotoQueueIndicator from '@/app/_components/PhotoQueueIndicator'
import { cookies } from 'next/headers'

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode
}) {
  // Direct call so Next.js static analysis marks all (app) routes as dynamic.
  await cookies()
  const profile = await requireAuth()

  return (
    <div className="min-h-screen bg-bg">
      <AppNav role={profile.role as Role} name={`${profile.first_name} ${profile.last_name}`.trim()} />
      {/* On mobile: push content below the fixed top bar. On md+: push content right of the fixed sidebar. */}
      <div className="pt-14 md:pt-0 md:ml-60">
        {children}
      </div>
      {/* Background photo upload queue — keeps running across page changes. */}
      <PhotoQueueIndicator userId={profile.id} />
    </div>
  )
}
