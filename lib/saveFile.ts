// Hands a file made in the browser (PDF, ZIP) to the user.
//
// Desktop / Android: the usual <a download> link with a blob: URL.
//
// iPhone / iPad: blob: download links don't work reliably there — in the
// home-screen app they open a viewer with no way back, or do nothing. Use
// the share sheet instead (Save to Files, Mail, AirDrop, Print…).
//
// The share sheet needs a fresh tap: iOS refuses navigator.share() if
// building the file took more than a moment after the user's tap. In that
// case a small "PDF ready" bar appears and the user taps Share there.
//
// Never throws — callers show their own "Failed to generate" errors for the
// generating step only.

function isIOS(): boolean {
  if (typeof navigator === 'undefined') return false
  // iPadOS reports itself as a Mac, so also check for a touch screen.
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

function linkDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  // Give the browser time to start reading the blob before it's released.
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

function errorName(e: unknown): string {
  const n = (e as { name?: unknown } | null)?.name
  return typeof n === 'string' ? n : ''
}

// Returns 'shared' | 'cancelled' | 'needs-tap' | 'unsupported'.
async function tryShare(file: File): Promise<'shared' | 'cancelled' | 'needs-tap' | 'unsupported'> {
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean }
  if (!nav.share || !nav.canShare?.({ files: [file] })) return 'unsupported'
  try {
    await nav.share({ files: [file], title: file.name })
    return 'shared'
  } catch (e) {
    const name = errorName(e)
    if (name === 'AbortError') return 'cancelled'      // user closed the share sheet
    if (name === 'NotAllowedError') return 'needs-tap' // tap was too long ago
    console.warn('[saveFile] share failed', e)
    return 'unsupported'
  }
}

const BAR_ID = 'earthcare-file-ready'

// "PDF ready — Share" bar for when the share sheet needs a fresh tap, or as a
// last resort an "Open" link to the file. Plain DOM so it works from any
// page without wiring up React state.
function showReadyBar(file: File, mode: 'share' | 'open') {
  document.getElementById(BAR_ID)?.remove()
  const url = mode === 'open' ? URL.createObjectURL(file) : null

  const bar = document.createElement('div')
  bar.id = BAR_ID
  bar.setAttribute('role', 'status')
  bar.style.cssText = [
    'position:fixed', 'left:12px', 'right:12px', 'z-index:2147483000',
    'bottom:calc(env(safe-area-inset-bottom, 0px) + 12px)',
    'display:flex', 'align-items:center', 'gap:10px', 'padding:12px 14px',
    'border-radius:12px', 'background:#14532d', 'color:#fff',
    'font:500 14px/1.3 -apple-system, system-ui, sans-serif',
    'box-shadow:0 8px 24px rgba(0,0,0,.25)', 'max-width:520px', 'margin:0 auto',
  ].join(';')

  const label = document.createElement('span')
  label.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
  label.textContent = `${file.name} is ready`

  const close = () => {
    bar.remove()
    if (url) setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  const btnCss = 'flex-shrink:0;padding:8px 14px;border-radius:8px;border:0;background:#fff;color:#14532d;font:600 14px -apple-system, system-ui, sans-serif;text-decoration:none'
  let action: HTMLElement
  if (mode === 'share') {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = 'Share / Save'
    btn.style.cssText = btnCss
    btn.onclick = async () => {
      const result = await tryShare(file)
      if (result === 'shared' || result === 'cancelled') close()
      else if (result === 'unsupported') { close(); showReadyBar(file, 'open') }
    }
    action = btn
  } else {
    const a = document.createElement('a')
    a.href = url as string
    a.target = '_blank'
    a.rel = 'noopener'
    a.textContent = 'Open'
    a.style.cssText = btnCss
    a.onclick = () => setTimeout(close, 500)
    action = a
  }

  const dismiss = document.createElement('button')
  dismiss.type = 'button'
  dismiss.setAttribute('aria-label', 'Dismiss')
  dismiss.textContent = '✕'
  dismiss.style.cssText = 'flex-shrink:0;padding:6px 8px;border:0;background:transparent;color:#fff;font-size:16px'
  dismiss.onclick = close

  bar.append(label, action, dismiss)
  document.body.appendChild(bar)
}

export async function saveBlob(blob: Blob, filename: string): Promise<void> {
  try {
    if (!isIOS()) { linkDownload(blob, filename); return }

    const type = blob.type || (filename.toLowerCase().endsWith('.pdf') ? 'application/pdf' : filename.toLowerCase().endsWith('.zip') ? 'application/zip' : 'application/octet-stream')
    const file = new File([blob], filename, { type })
    const result = await tryShare(file)
    if (result === 'needs-tap') showReadyBar(file, 'share')
    else if (result === 'unsupported') showReadyBar(file, 'open')
  } catch (e) {
    console.warn('[saveFile] could not hand over file — falling back to a download link', e)
    try { linkDownload(blob, filename) } catch { /* nothing more we can do */ }
  }
}
