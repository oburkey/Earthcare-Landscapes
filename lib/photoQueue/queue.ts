// Browser-only background photo upload queue.
//
// Photos are saved to IndexedDB first (with their lot / extra job /
// incident, type, category and note), then uploaded in the background,
// 3 at a time, straight to R2 via presigned URLs (server side: ./server.ts,
// reached through app/api/photo-queue/*).
//
// Never lose a photo: an item is only deleted from the device once the R2
// upload AND the database row are both confirmed. Any failure (bad signal,
// signed out, server error) keeps the item and retries with backoff.
// Errors that retrying can't fix (lot deleted, no permission) mark the item
// "needs attention"; it still stays on the device until the user retries
// or discards it.
//
// The queue survives reloads (IndexedDB) and resumes when the app reopens.
// Only one tab uploads at a time (Web Locks); other tabs see the queue via
// BroadcastChannel.

import { preparePhoto } from './prepare'
import { targetKey, type ConfirmResult, type PhotoMeta, type PhotoTarget, type PresignResult } from './types'

export type QueueItem = {
  id: string            // also the R2 file name, so retries reuse the same key
  ownerId: string       // user who added it — only uploaded while they're signed in
  target: PhotoTarget
  meta: PhotoMeta
  blob: Blob
  contentType: string
  filename: string
  createdAt: number
  stage: 'upload' | 'confirm' // 'confirm' = already in R2, DB row still to add
  attempts: number
  nextAttemptAt: number
  lastError: string | null
  blocked: boolean      // needs the user: retrying automatically won't help
}

export type QueueState = {
  items: QueueItem[]
  activeIds: string[]
  // "Uploading 4 of 12": counts for the current run, reset when it empties.
  batchDone: number
  batchTotal: number
  online: boolean
  userId: string | null
}

export type UploadedEvent = { target: PhotoTarget; storagePath: string }

const DB_NAME = 'earthcare-photo-queue'
const STORE = 'items'
const CONCURRENCY = 3
const LOCK_NAME = 'earthcare-photo-queue'
const CHANNEL_NAME = 'earthcare-photo-queue'
const STEP_TIMEOUT_MS = 90_000

// ── IndexedDB ───────────────────────────────────────────────────────────────

let dbPromise: Promise<IDBDatabase> | null = null

// iOS Safari closes IndexedDB connections while the app is in the background
// (and the browser can close them under storage pressure). A closed
// connection is never reusable, so forget it and open a fresh one next time.
function forgetDb(db?: IDBDatabase) {
  if (db) { try { db.close() } catch { /* already closed */ } }
  dbPromise = null
}

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      let req: IDBOpenDBRequest
      try {
        req = indexedDB.open(DB_NAME, 1)
      } catch (e) {
        dbPromise = null
        reject(e instanceof Error ? e : new Error('Could not open photo storage'))
        return
      }
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'id' })
      }
      req.onsuccess = () => {
        const db = req.result
        db.onclose = () => { if (dbPromise) forgetDb() }
        db.onversionchange = () => forgetDb(db)
        resolve(db)
      }
      req.onerror = () => { dbPromise = null; reject(req.error ?? new Error('Could not open photo storage')) }
      req.onblocked = () => { /* another tab is upgrading — onsuccess follows */ }
    })
  }
  return dbPromise
}

// "InvalidStateError: database connection is closing" and friends — the
// connection died underneath us; a fresh connection fixes it.
function isClosedConnectionError(e: unknown): boolean {
  if (!(e instanceof Error) && !(typeof DOMException !== 'undefined' && e instanceof DOMException)) return false
  const err = e as { name?: string; message?: string }
  return err.name === 'InvalidStateError' || /connection is clos|database.*clos/i.test(err.message ?? '')
}

function runTx<T>(db: IDBDatabase, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const t = db.transaction(STORE, mode) // throws InvalidStateError on a closed connection
    const req = run(t.objectStore(STORE))
    t.oncomplete = () => resolve(req ? req.result : undefined)
    t.onerror = () => reject(t.error ?? new Error('Photo storage error'))
    t.onabort = () => reject(t.error ?? new Error('Photo storage error'))
  })
}

async function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await openDb()
  try {
    return await runTx(db, mode, run)
  } catch (e) {
    if (!isClosedConnectionError(e)) throw e
    // Reopen once and retry; a second failure goes to the caller, which
    // keeps the item and retries later.
    forgetDb(db)
    return runTx(await openDb(), mode, run)
  }
}

const idbPut = (item: QueueItem) => tx('readwrite', (s) => s.put(item))
const idbDelete = (id: string) => tx('readwrite', (s) => s.delete(id))
const idbAll = async () => ((await tx<QueueItem[]>('readonly', (s) => s.getAll())) ?? [])

// ── State + subscriptions ───────────────────────────────────────────────────

let state: QueueState = { items: [], activeIds: [], batchDone: 0, batchTotal: 0, online: true, userId: null }
const listeners = new Set<() => void>()
const uploadedListeners = new Set<(e: UploadedEvent) => void>()
const SERVER_STATE: QueueState = { items: [], activeIds: [], batchDone: 0, batchTotal: 0, online: true, userId: null }

function setState(patch: Partial<QueueState>) {
  state = { ...state, ...patch }
  if (state.items.length === 0 && state.activeIds.length === 0) state = { ...state, batchDone: 0, batchTotal: 0 }
  for (const l of listeners) l()
}

export function subscribe(l: () => void): () => void {
  listeners.add(l)
  return () => { listeners.delete(l) }
}
export const getSnapshot = () => state
export const getServerSnapshot = () => SERVER_STATE

export function onPhotoUploaded(l: (e: UploadedEvent) => void): () => void {
  uploadedListeners.add(l)
  return () => { uploadedListeners.delete(l) }
}

function emitUploaded(e: UploadedEvent) {
  for (const l of uploadedListeners) l(e)
}

// ── Cross-tab ───────────────────────────────────────────────────────────────

type ChannelMsg = { type: 'changed' } | { type: 'uploaded'; event: UploadedEvent }
let channel: BroadcastChannel | null = null
let isLeader = false

function broadcast(msg: ChannelMsg) {
  try { channel?.postMessage(msg) } catch { /* ignore */ }
}

async function reloadFromDb() {
  const items = (await idbAll()).sort((a, b) => a.createdAt - b.createdAt)
  const known = new Set(state.items.map((i) => i.id))
  const added = items.filter((i) => !known.has(i.id)).length
  setState({ items, batchTotal: state.batchTotal + added })
}

// ── Public API ──────────────────────────────────────────────────────────────

let started = false

// Called once from the app layout (PhotoQueueIndicator) with the signed-in user.
export function startPhotoQueue(userId: string) {
  setState({ userId })
  if (started || typeof window === 'undefined') { schedule(); return }
  started = true

  setState({ online: navigator.onLine })
  // Resume handlers must never throw — anything here runs straight after iOS
  // brings the app back, when storage and network may still be waking up.
  window.addEventListener('online', () => safely(() => { setState({ online: true }); retryWaitingNow() }))
  window.addEventListener('offline', () => safely(() => setState({ online: false })))
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') safely(resumeAfterBackground)
  })
  // iOS home-screen apps restored from the back/forward cache fire pageshow
  // (persisted) rather than a fresh load.
  window.addEventListener('pageshow', (e) => { if (e.persisted) safely(resumeAfterBackground) })

  // Ask the browser not to evict queued photos under storage pressure.
  navigator.storage?.persist?.().catch(() => null)

  if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(CHANNEL_NAME)
    channel.onmessage = (ev: MessageEvent<ChannelMsg>) => {
      if (ev.data?.type === 'uploaded') {
        // Another tab finished one — keep this tab's indicator and pages in step.
        setState({ batchDone: state.batchDone + 1 })
        emitUploaded(ev.data.event)
      } else if (ev.data?.type === 'changed') {
        reloadFromDb().then(schedule).catch(() => null)
      }
    }
  }

  reloadFromDb()
    .then(() => setState({ batchTotal: state.items.length, batchDone: 0 }))
    .catch((e) => console.error('[photoQueue] could not load queue', e))
    .finally(becomeLeader)
}

// Saves photos to the device and queues them. Resolves once every photo is
// safely in IndexedDB — uploading carries on in the background.
export async function enqueuePhotos(
  files: File[],
  target: PhotoTarget,
  meta: PhotoMeta,
  onPrepared?: (done: number, total: number) => void,
): Promise<void> {
  const ownerId = state.userId
  if (!ownerId) throw new Error('Upload queue not ready — reload the page and try again.')
  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    const prepared = await preparePhoto(file)
    const item: QueueItem = {
      id: crypto.randomUUID(),
      ownerId,
      target,
      meta,
      blob: prepared.blob,
      contentType: prepared.contentType,
      filename: file.name,
      createdAt: Date.now() + i / 1000,
      stage: 'upload',
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
      blocked: false,
    }
    await idbPut(item) // throws if the device can't store it — caller shows the error
    setState({ items: [...state.items, item], batchTotal: state.batchTotal + 1 })
    onPrepared?.(i + 1, files.length)
    schedule()
    broadcast({ type: 'changed' }) // lets the uploading tab start on it straight away
  }
}

export async function retryItem(id: string) {
  const item = state.items.find((i) => i.id === id)
  if (!item) return
  const next = { ...item, blocked: false, nextAttemptAt: 0, lastError: null }
  await idbPut(next)
  replaceItem(next)
  broadcast({ type: 'changed' })
  schedule()
}

// Only ever called after the user confirms — this deletes a photo that has
// NOT been uploaded.
export async function discardItem(id: string) {
  if (state.activeIds.includes(id)) return
  await idbDelete(id)
  setState({ items: state.items.filter((i) => i.id !== id), batchTotal: Math.max(0, state.batchTotal - 1) })
  broadcast({ type: 'changed' })
}

// ── Worker ──────────────────────────────────────────────────────────────────

function replaceItem(next: QueueItem) {
  setState({ items: state.items.map((i) => i.id === next.id ? next : i) })
}

function safely(fn: () => void) {
  try { fn() } catch (e) { console.warn('[photoQueue] resume step failed — will retry', e) }
}

// Back from the background: the old IndexedDB connection may be closed and
// the network may not be up yet. Re-read the queue on a fresh connection (a
// failure is fine — the next resume or retry tries again) and retry waiting
// items.
function resumeAfterBackground() {
  setState({ online: navigator.onLine })
  if (!started) return
  reloadFromDb()
    .catch((e) => { forgetDb(); console.warn('[photoQueue] could not re-read queue after resume', e) })
    .finally(retryWaitingNow)
}

function retryWaitingNow() {
  let changed = false
  const items = state.items.map((i) => {
    if (!i.blocked && i.nextAttemptAt > Date.now()) { changed = true; return { ...i, nextAttemptAt: 0 } }
    return i
  })
  if (changed) setState({ items })
  schedule()
}

function becomeLeader() {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks
  if (!locks?.request) { isLeader = true; schedule(); return }
  // Waits until no other tab holds the lock, then keeps it for the life of
  // this tab (the promise never resolves). Closing the tab releases it.
  locks.request(LOCK_NAME, () => {
    isLeader = true
    reloadFromDb().catch(() => null).finally(schedule)
    return new Promise<void>(() => {})
  }).catch(() => { isLeader = true; schedule() })
}

let timer: ReturnType<typeof setTimeout> | null = null

function schedule() {
  if (timer) { clearTimeout(timer); timer = null }
  if (!isLeader || !state.userId) return
  if (!state.online) return

  const now = Date.now()
  const eligible = state.items.filter((i) =>
    !i.blocked && i.ownerId === state.userId && !state.activeIds.includes(i.id) && i.nextAttemptAt <= now)
  const slots = CONCURRENCY - state.activeIds.length
  for (const item of eligible.slice(0, Math.max(0, slots))) void processItem(item)

  // Wake up for the next item waiting on a retry delay.
  const waiting = state.items
    .filter((i) => !i.blocked && i.ownerId === state.userId && !state.activeIds.includes(i.id) && i.nextAttemptAt > now)
    .map((i) => i.nextAttemptAt)
  if (waiting.length > 0) timer = setTimeout(schedule, Math.max(500, Math.min(...waiting) - now))
}

class QueueError extends Error {
  constructor(message: string, public permanent: boolean, public reupload = false) { super(message) }
}

function backoffMs(attempts: number): number {
  // 2s, 4s, 8s … capped at 2 minutes, with a little jitter.
  return Math.min(120_000, 2000 * 2 ** Math.min(attempts, 6)) + Math.random() * 1000
}

// POST to one of the app/api/photo-queue routes. Any network problem,
// timeout, or a redirect to /login (signed out) is a retryable error.
async function postJson<T>(path: string, body: unknown, label: string): Promise<T> {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), STEP_TIMEOUT_MS)
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      cache: 'no-store',
      signal: ctrl.signal,
    })
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new QueueError('Signed out — sign in again to finish uploading', false)
    }
    if (!res.ok) throw new QueueError(`${label} failed (${res.status}) — will retry`, false)
    return await res.json() as T
  } catch (e) {
    if (e instanceof QueueError) throw e
    throw new QueueError(ctrl.signal.aborted ? `${label} timed out — weak signal?` : 'No connection — will retry', false)
  } finally {
    clearTimeout(t)
  }
}

async function putToR2(url: string, item: QueueItem) {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), STEP_TIMEOUT_MS)
  try {
    const res = await fetch(url, { method: 'PUT', body: item.blob, headers: { 'Content-Type': item.contentType }, signal: ctrl.signal })
    if (!res.ok) throw new QueueError(`Upload failed (${res.status})`, false)
  } catch (e) {
    if (e instanceof QueueError) throw e
    throw new QueueError(ctrl.signal.aborted ? 'Upload timed out — weak signal?' : 'No connection to storage — will retry', false)
  } finally {
    clearTimeout(t)
  }
}

async function processItem(start: QueueItem) {
  setState({ activeIds: [...state.activeIds, start.id] })
  let item = start
  try {
    if (item.stage === 'upload') {
      const p = await postJson<PresignResult>('/api/photo-queue/presign', {
        target: item.target, uploadId: item.id, contentType: item.contentType, size: item.blob.size,
      }, 'Starting upload')
      if (!p.ok) throw new QueueError(p.error, p.permanent)
      await putToR2(p.url, item)
      item = { ...item, stage: 'confirm' }
      await idbPut(item)
      replaceItem(item)
    }

    const c = await postJson<ConfirmResult>('/api/photo-queue/confirm', { target: item.target, uploadId: item.id, meta: item.meta }, 'Saving photo')
    if (!c.ok) throw new QueueError(c.error, c.permanent, c.reupload)

    // Upload and DB row both confirmed — only now remove it from the device.
    await idbDelete(item.id)
    setState({
      items: state.items.filter((i) => i.id !== item.id),
      activeIds: state.activeIds.filter((id) => id !== item.id),
      batchDone: state.batchDone + 1,
    })
    const event = { target: item.target, storagePath: c.storagePath }
    emitUploaded(event)
    broadcast({ type: 'uploaded', event })
    broadcast({ type: 'changed' })
  } catch (e) {
    const err = e instanceof QueueError ? e : new QueueError(e instanceof Error ? e.message : 'Upload failed — will retry', false)
    const attempts = item.attempts + 1
    const failed: QueueItem = {
      ...item,
      stage: err.reupload ? 'upload' : item.stage,
      attempts,
      lastError: err.message,
      blocked: err.permanent,
      nextAttemptAt: err.permanent ? 0 : Date.now() + backoffMs(attempts),
    }
    try { await idbPut(failed) } catch (storeErr) { console.error('[photoQueue] could not save retry state', storeErr) }
    setState({
      items: state.items.map((i) => i.id === failed.id ? failed : i),
      activeIds: state.activeIds.filter((id) => id !== item.id),
    })
    broadcast({ type: 'changed' })
  } finally {
    schedule()
  }
}

export function pendingForTarget(s: QueueState, target: PhotoTarget): QueueItem[] {
  const key = targetKey(target)
  return s.items.filter((i) => targetKey(i.target) === key)
}
