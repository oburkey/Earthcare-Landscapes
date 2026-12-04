// Browser-only: resize + compress a photo before it's queued.
//  - long edge at most 2000px, JPEG quality 0.8
//  - EXIF rotation applied (createImageBitmap 'from-image'; the <img>
//    fallback relies on the browser's default image-orientation, which
//    Safari/Chrome both apply)
//  - a JPEG that's already small (≤ 2000px and ≤ 1 MB) is kept as-is
//  - if the image can't be decoded at all, the original file is kept rather
//    than dropping the photo

const MAX_EDGE = 2000
const QUALITY = 0.8
const SMALL_BYTES = 1024 * 1024

export type PreparedPhoto = { blob: Blob; contentType: string }

type Source = { draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void; width: number; height: number; close: () => void }

async function decode(file: File): Promise<Source> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions)
      return { width: bmp.width, height: bmp.height, draw: (ctx, w, h) => ctx.drawImage(bmp, 0, 0, w, h), close: () => bmp.close() }
    } catch { /* fall through — e.g. HEIC on some Safari versions */ }
  }
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Could not read image'))
      el.src = url
    })
    return { width: img.naturalWidth, height: img.naturalHeight, draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h), close: () => URL.revokeObjectURL(url) }
  } catch (e) {
    URL.revokeObjectURL(url)
    throw e
  }
}

function isJpeg(file: File): boolean {
  return file.type === 'image/jpeg' || /\.jpe?g$/i.test(file.name)
}

export async function preparePhoto(file: File): Promise<PreparedPhoto> {
  let src: Source
  try {
    src = await decode(file)
  } catch {
    return { blob: file, contentType: file.type || 'image/jpeg' }
  }

  try {
    const longEdge = Math.max(src.width, src.height)
    if (isJpeg(file) && longEdge <= MAX_EDGE && file.size <= SMALL_BYTES) {
      return { blob: file, contentType: 'image/jpeg' }
    }

    const scale = Math.min(1, MAX_EDGE / longEdge)
    const w = Math.max(1, Math.round(src.width * scale))
    const h = Math.max(1, Math.round(src.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return { blob: file, contentType: file.type || 'image/jpeg' }
    src.draw(ctx, w, h)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', QUALITY))
    // Free the canvas memory straight away — matters on iPads doing 20+ photos.
    canvas.width = 0
    canvas.height = 0
    if (!blob) return { blob: file, contentType: file.type || 'image/jpeg' }
    // Never make an already-JPEG photo bigger.
    if (isJpeg(file) && longEdge <= MAX_EDGE && blob.size >= file.size) return { blob: file, contentType: 'image/jpeg' }
    return { blob, contentType: 'image/jpeg' }
  } finally {
    src.close()
  }
}
