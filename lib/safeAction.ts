// Keeps a failed server action call off the "Something went wrong" screen.
//
// In React 19, an error thrown inside a transition — startTransition(async …)
// or a useActionState form action — goes to the nearest error boundary. A
// server action call throws (rather than returning { error }) when the
// request itself fails: no signal, iOS waking up after the app was in the
// background, or a newer deployment. These helpers catch that and report it
// instead:
//
// - runSafely(): wrap the body of startTransition(async …)
// - safeFormAction(): wrap the action passed to useActionState
//
// Next.js redirect() / notFound() are still rethrown so navigation works
// (e.g. an action that redirects to the new record, or to /login when signed
// out).

import { unstable_rethrow } from 'next/navigation'
import { announceAppUpdated, isStaleDeployError } from '@/lib/staleDeploy'

const ACTION_FAILED_EVENT = 'earthcare:action-failed'

export function describeActionError(e: unknown): string {
  if (isStaleDeployError(e)) {
    announceAppUpdated()
    return 'The app was updated — reload the page and try again.'
  }
  return "Couldn't reach the server — this may not have saved. Check your signal and try again."
}

// Shows the app-wide "couldn't save" toast (app/_components/ActionErrorToast.tsx).
export function notifyActionFailed(message: string): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<string>(ACTION_FAILED_EVENT, { detail: message }))
}

export function onActionFailed(callback: (message: string) => void): () => void {
  const handler = (e: Event) => callback((e as CustomEvent<string>).detail)
  window.addEventListener(ACTION_FAILED_EVENT, handler)
  return () => window.removeEventListener(ACTION_FAILED_EVENT, handler)
}

function report(e: unknown, label: string): string {
  unstable_rethrow(e) // redirect() / notFound() — let Next.js handle them
  console.warn(`[${label}] server call failed`, e)
  return describeActionError(e)
}

// startTransition(() => runSafely(async () => { … }))
// onError defaults to the app-wide toast.
export async function runSafely(
  body: () => Promise<unknown>,
  onError: (message: string) => void = notifyActionFailed,
): Promise<void> {
  try {
    await body()
  } catch (e) {
    onError(report(e, 'transition'))
  }
}

// useActionState(safeFormAction(serverAction), null)
// A failed call becomes { error } in the form's state, shown where the form
// already shows its errors. Every state type in types/actions.ts has `error`.
export function safeFormAction<S, P>(
  action: (state: Awaited<S>, payload: P) => S | Promise<S>,
): (state: Awaited<S>, payload: P) => Promise<S> {
  return async (state, payload) => {
    try {
      return await action(state, payload)
    } catch (e) {
      return { error: report(e, 'form action') } as S
    }
  }
}
