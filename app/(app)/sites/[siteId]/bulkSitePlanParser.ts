// Pure parsing/matching logic for bulk site plan import — no 'use client' or
// 'use server' directive so it can be imported from either side. Kept
// side-effect free and easy to unit-test independently of the upload UI.

// Known filename prefixes used across the different developments this app
// tracks. A filename starting with some other short letter code (2-4
// letters followed by the lot number, e.g. "MAN_07 & 08_...") is also
// accepted — matching is scoped to one stage, so the prefix itself is never
// used to pick a lot. The preview table always shows what was parsed, and
// every row can be corrected or skipped before anything is imported.
export const KNOWN_SITE_PREFIXES = ['TL', 'HB', 'PW', 'MH'] as const

export type ParsedFilename = {
  sitePrefix: string | null
  // One or more lot numbers, leading zeros stripped. Combined filenames
  // ("HB_108-109_...", "MAN_07 & 08_...") give several lots sharing one plan.
  lotNumbers: number[]
  homeDesign: string | null
}

function detectPrefix(base: string): string | null {
  const upper = base.toUpperCase()
  const known = KNOWN_SITE_PREFIXES.find((p) => upper.startsWith(p))
  if (known) return known
  const generic = base.match(/^([A-Za-z]{2,4})[_\s-]*\d/)
  return generic ? generic[1].toUpperCase() : null
}

// Examples this must satisfy:
//   "TLB328_KINGFISH_SITE PLAN_Rev 5.pdf" -> { sitePrefix: 'TL',  lotNumbers: [328],      homeDesign: 'Kingfish' }
//   "HB_070_LANDSCAPING_REV A.pdf"        -> { sitePrefix: 'HB',  lotNumbers: [70],       homeDesign: null }
//   "HB_108-109_LANDSCAPING.pdf"          -> { sitePrefix: 'HB',  lotNumbers: [108, 109], homeDesign: null }
//   "MAN_07 & 08_SITE PLAN.pdf"           -> { sitePrefix: 'MAN', lotNumbers: [7, 8],     homeDesign: null }
export function parseSitePlanFilename(filename: string): ParsedFilename {
  const base = filename.replace(/\.[^/.]+$/, '') // strip extension

  const sitePrefix = detectPrefix(base)
  if (!sitePrefix) return { sitePrefix: null, lotNumbers: [], homeDesign: null }

  const afterPrefix = base.slice(sitePrefix.length)

  // First 2-4 digit run after the prefix (a leading non-digit like the "B" in
  // "TLB328", or an underscore like in "HB_070", is skipped automatically).
  const lotMatch = afterPrefix.match(/\d{2,4}/)
  if (!lotMatch || lotMatch.index == null) {
    return { sitePrefix, lotNumbers: [], homeDesign: null }
  }
  const lotNumbers = [parseInt(lotMatch[0], 10)] // strips leading zeros, e.g. "070" -> 70
  let afterLot = afterPrefix.slice(lotMatch.index + lotMatch[0].length)

  // Combined lots: "108-109", "07 & 08", "07&08". Each extra number is a
  // separate lot (not a range, and not a home design). Requires 2-4 digits
  // so a short revision suffix like "-2" isn't mistaken for a lot.
  for (;;) {
    const extra = afterLot.match(/^\s*(?:-|&)\s*(\d{2,4})(?!\d)/)
    if (!extra) break
    const n = parseInt(extra[1], 10)
    if (!lotNumbers.includes(n)) lotNumbers.push(n)
    afterLot = afterLot.slice(extra[0].length)
  }

  // Home design (NLV only) — the underscore/space/dash-delimited word(s)
  // sitting directly between the lot number(s) and a "SITE PLAN"/"LANDSCAPING"
  // marker. Providence filenames have no such word (marker follows the lot
  // number immediately), so this naturally comes back null for them.
  let homeDesign: string | null = null
  const markerMatch = afterLot.match(/SITE\s*PLAN|LANDSCAPING/i)
  if (markerMatch && markerMatch.index != null) {
    const between = afterLot.slice(0, markerMatch.index).replace(/^[_\s&-]+|[_\s&-]+$/g, '')
    if (between) {
      homeDesign = between
        .split(/[_\s-]+/)
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(' ')
    }
  }

  return { sitePrefix, lotNumbers, homeDesign }
}

// The DB has no explicit "site abbreviation" column, so this derives a
// best-effort short code from the site name to compare against a parsed
// filename prefix (e.g. "Tuart Lakes" -> "TL"). It's intentionally a
// heuristic — the preview table always lets the admin pick/correct the
// matched lot by hand, so a wrong or missing guess here never causes a
// silent mismatch.
export function deriveSiteAbbreviation(siteName: string): string {
  const STOPWORDS = new Set(['the', 'estate', 'stage', 'park', 'of', 'and', 'at'])
  const words = siteName
    .split(/\s+/)
    .map((w) => w.replace(/[^a-zA-Z]/g, ''))
    .filter((w) => w.length > 0 && !STOPWORDS.has(w.toLowerCase()))

  if (words.length >= 2) return words.map((w) => w[0].toUpperCase()).join('').slice(0, 3)
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return ''
}

export type MatchableLot = {
  id: string
  lotNumber: string
  siteId: string
  siteName: string
  stageId: string
  stageName: string
  homeDesign: string | null
}

// Numeric part of a stored lot number, ignoring leading zeros and any prefix:
// "327", "0327" and "TLB327" all give 327.
export function lotNumberValue(lotNumber: string): number | null {
  const digits = lotNumber.match(/\d+/)
  return digits ? parseInt(digits[0], 10) : null
}

// Existing lots whose number equals n, ignoring leading zeros (89, 089 and
// 0089 are the same lot).
export function findLotsByNumber<T extends { lotNumber: string }>(lots: T[], n: number): T[] {
  return lots.filter((lot) => lotNumberValue(lot.lotNumber) === n)
}

// Lot number for a NEW lot, zero-padded the same way as the stage's existing
// lots: if any all-digit lot number starts with a 0 (e.g. "088"), pad to the
// most common width among those; otherwise no padding. An empty stage, or
// one with no zero-padded lots, gets the plain number.
export function formatNewLotNumber(n: number, existingLotNumbers: string[]): string {
  const widths = new Map<number, number>()
  for (const ln of existingLotNumbers) {
    const t = ln.trim()
    if (/^0\d+$/.test(t)) widths.set(t.length, (widths.get(t.length) ?? 0) + 1)
  }
  let width = 0
  let best = 0
  for (const [w, count] of widths) {
    if (count > best || (count === best && w > width)) { width = w; best = count }
  }
  return String(n).padStart(width, '0')
}

// One lot a file should be attached to:
//  - matchedLotId set             → existing lot, ready
//  - matchedLotId null, canCreate → no lot with this number yet; can be created
//  - otherwise                    → skipped (skipReason says why)
export type BulkTarget = {
  parsedLotNumber: number | null
  matchedLotId: string | null
  canCreate: boolean
  newLotNumber: string | null // formatted number the created lot would get
  skipReason: string | null
}

export type BulkFileMatch = {
  parsedHomeDesign: string | null
  targets: BulkTarget[]
}

export function targetForLotNumber(n: number, lots: MatchableLot[]): BulkTarget {
  const candidates = findLotsByNumber(lots, n)
  if (candidates.length === 1) {
    return { parsedLotNumber: n, matchedLotId: candidates[0].id, canCreate: false, newLotNumber: null, skipReason: null }
  }
  if (candidates.length > 1) {
    // Never create a duplicate, and never guess between two existing lots.
    return { parsedLotNumber: n, matchedLotId: null, canCreate: false, newLotNumber: null, skipReason: `more than one lot ${n} in this stage — pick one` }
  }
  return {
    parsedLotNumber: n,
    matchedLotId: null,
    canCreate: true,
    newLotNumber: formatNewLotNumber(n, lots.map((l) => l.lotNumber)),
    skipReason: null,
  }
}

// Matches on lot number only. The lot pool is a single stage (see
// getLotsForBulkMatch), so every candidate is already on the right site.
export function matchFilenameToLot(filename: string, lots: MatchableLot[]): BulkFileMatch {
  const parsed = parseSitePlanFilename(filename)

  if (parsed.lotNumbers.length === 0) {
    return {
      parsedHomeDesign: parsed.homeDesign,
      targets: [{ parsedLotNumber: null, matchedLotId: null, canCreate: false, newLotNumber: null, skipReason: 'no lot number in filename' }],
    }
  }

  return {
    parsedHomeDesign: parsed.homeDesign,
    targets: parsed.lotNumbers.map((n) => targetForLotNumber(n, lots)),
  }
}
