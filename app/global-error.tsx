'use client'

import ErrorScreen from '@/app/_components/ErrorScreen'

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  return (
    <html lang="en">
      <body>
        <ErrorScreen error={error} reset={reset} boundary="global" />
      </body>
    </html>
  )
}
