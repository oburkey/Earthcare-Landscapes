// Server-side R2 utility using Cloudflare's S3-compatible API.
// Only import this from Server Components, Server Actions, or Route Handlers.

import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3'
import type { S3ClientConfig } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

function createClient(extra: Partial<S3ClientConfig> = {}): S3Client {
  const accountId       = process.env.CLOUDFLARE_R2_ACCOUNT_ID
  const accessKeyId     = process.env.CLOUDFLARE_R2_ACCESS_KEY_ID
  const secretAccessKey = process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY

  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error(
      'Missing Cloudflare R2 environment variables.\n' +
      'Set CLOUDFLARE_R2_ACCOUNT_ID, CLOUDFLARE_R2_ACCESS_KEY_ID, and ' +
      'CLOUDFLARE_R2_SECRET_ACCESS_KEY in .env.local'
    )
  }

  return new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
    ...extra,
  })
}

function getBucket(): string {
  const name = process.env.CLOUDFLARE_R2_BUCKET_NAME
  if (!name) throw new Error('Missing CLOUDFLARE_R2_BUCKET_NAME environment variable.')
  return name
}

export async function uploadToR2(
  key: string,
  body: Buffer | Uint8Array,
  contentType: string
): Promise<void> {
  await createClient().send(
    new PutObjectCommand({
      Bucket: getBucket(),
      Key: key,
      Body: body,
      ContentType: contentType,
    })
  )
}

export async function deleteFromR2(key: string): Promise<void> {
  await createClient().send(
    new DeleteObjectCommand({ Bucket: getBucket(), Key: key })
  )
}

export async function getR2SignedUrlSafe(
  key: string,
  expiresInSeconds = 3600
): Promise<string> {
  try {
    return await getR2SignedUrl(key, expiresInSeconds)
  } catch {
    return ''
  }
}

// downloadName makes the browser save the file under that name instead of
// opening it (Content-Disposition: attachment).
export async function getR2SignedUrl(
  key: string,
  expiresInSeconds = 3600,
  downloadName?: string
): Promise<string> {
  const client = createClient()
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: getBucket(),
      Key: key,
      ...(downloadName
        ? { ResponseContentDisposition: `attachment; filename="${downloadName.replace(/[^\w.\- ]/g, '_')}"` }
        : {}),
    }),
    { expiresIn: expiresInSeconds }
  )
}

// Fetches the file server-side (no CORS) and returns it as a data URL.
// Returns '' on any error so callers can treat it as "no file".
export async function getR2FileAsDataUrl(
  key: string,
  mimeType = 'image/png'
): Promise<string> {
  try {
    const client   = createClient()
    const response = await client.send(new GetObjectCommand({ Bucket: getBucket(), Key: key }))
    if (!response.Body) return ''
    const chunks: Uint8Array[] = []
    for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
      chunks.push(chunk)
    }
    return `data:${mimeType};base64,${Buffer.concat(chunks).toString('base64')}`
  } catch {
    return ''
  }
}

// Presigned PUT for a direct browser upload to one exact key. The browser
// must send the same Content-Type header. Checksums are turned off for this
// client: newer AWS SDKs add CRC32 checksum parameters to presigned PUTs by
// default, which a plain browser fetch can't satisfy.
export async function getR2PresignedPutUrl(
  key: string,
  contentType: string,
  expiresInSeconds = 300
): Promise<string> {
  const client = createClient({
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
  return getSignedUrl(
    client,
    new PutObjectCommand({ Bucket: getBucket(), Key: key, ContentType: contentType }),
    // Sign Content-Type so the URL only accepts the declared image type.
    { expiresIn: expiresInSeconds, signableHeaders: new Set(['content-type']) }
  )
}

// Size and content type of an object, or null if it doesn't exist.
export async function headR2Object(
  key: string
): Promise<{ size: number; contentType: string | null } | null> {
  try {
    const res = await createClient().send(new HeadObjectCommand({ Bucket: getBucket(), Key: key }))
    return { size: res.ContentLength ?? 0, contentType: res.ContentType ?? null }
  } catch (e) {
    const status = (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
    if (status === 404 || (e as { name?: string })?.name === 'NotFound') return null
    throw e
  }
}
