// A tab left open across a deployment (common on iPads) keeps running the old
// JavaScript. Its server action calls then fail, or its code chunks no longer
// exist. Reloading the page once picks up the new code.
//
// - Server action missing on the new deployment: the server logs "Failed to
//   find Server Action" and returns a 404, which the client surfaces as "An
//   unexpected response was received from the server."
// - Code chunk missing: ChunkLoadError / "Loading chunk … failed".
//
// Note the 404 message is generic, so another failed server response can also
// trigger the reload. It happens at most once a minute per tab.

const STALE_DEPLOY_PATTERNS = [
  /Failed to find Server Action/i,
  /unexpected response was received from the server/i,
  /ChunkLoadError/i,
  /Loading (CSS )?chunk [\w-]+ failed/i,
  /Failed to fetch dynamically imported module/i,
]

const RELOAD_KEY = 'stale-deploy-reload-at'
const RELOAD_COOLDOWN_MS = 60_000

function errorText(err: unknown): string {
  if (typeof err === 'string') return err
  if (err && typeof err === 'object') {
    const e = err as { name?: unknown; message?: unknown }
    return `${typeof e.name === 'string' ? e.name : ''} ${typeof e.message === 'string' ? e.message : ''}`
  }
  return ''
}

export function isStaleDeployError(err: unknown): boolean {
  const text = errorText(err)
  return text !== '' && STALE_DEPLOY_PATTERNS.some((p) => p.test(text))
}

// ── Unsaved work ─────────────────────────────────────────────────────────────
// Pages with unsaved edits register here (see lib/useUnsavedChangesGuard.ts).
// While any are registered, a stale deployment never reloads the page — the
// "App updated" banner (StaleDeployReload.tsx) asks the user to save or copy
// their work and reload themselves instead.

const unsavedWork = new Set<string>()

export function setUnsavedWork(key: string, unsaved: boolean): void {
  if (unsaved) unsavedWork.add(key)
  else unsavedWork.delete(key)
}

export function hasUnsavedWork(): boolean {
  return unsavedWork.size > 0
}

const APP_UPDATED_EVENT = 'earthcare:app-updated'

// Shows the "App updated" banner. Called instead of reloading when there is
// unsaved work, and by save handlers that catch a stale-deployment error
// themselves (so it never reaches the global handlers).
export function announceAppUpdated(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(APP_UPDATED_EVENT))
}

export function onAppUpdated(callback: () => void): () => void {
  window.addEventListener(APP_UPDATED_EVENT, callback)
  return () => window.removeEventListener(APP_UPDATED_EVENT, callback)
}

// Returns true if a reload was started.
export function reloadOnceIfStaleDeploy(err: unknown): boolean {
  if (typeof window === 'undefined' || !isStaleDeployError(err)) return false
  // Never reload over unsaved edits — tell the user instead.
  if (hasUnsavedWork()) {
    announceAppUpdated()
    return false
  }
  try {
    const last = Number(window.sessionStorage.getItem(RELOAD_KEY) ?? 0)
    if (Date.now() - last < RELOAD_COOLDOWN_MS) return false
    window.sessionStorage.setItem(RELOAD_KEY, String(Date.now()))
  } catch {
    // Without storage we can't guard against a reload loop, so don't reload
    return false
  }
  window.location.reload()
  return true
}
