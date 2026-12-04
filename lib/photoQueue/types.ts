// Shared types for the background photo upload queue. Plain module (no
// directive) so both the client queue and the server actions can import it.

export type PhotoTargetKind = 'lot' | 'extra_job' | 'incident'

// What a photo belongs to. Only the id is sent — the server looks up the
// site/stage itself rather than trusting the client.
export type PhotoTarget = { kind: PhotoTargetKind; id: string }

export function targetKey(t: PhotoTarget): string {
  return `${t.kind}:${t.id}`
}

// Lot and extra job photos carry a type/category/note; incident photos don't.
export type PhotoMeta = {
  photoType: string | null
  photoCategory: string | null
  notes: string | null
}

export type PresignResult =
  | { ok: true; url: string; key: string }
  | { ok: false; error: string; permanent: boolean }

export type ConfirmResult =
  | { ok: true; storagePath: string }
  | { ok: false; error: string; permanent: boolean; reupload?: boolean }

export const MAX_PHOTO_BYTES = 10 * 1024 * 1024
