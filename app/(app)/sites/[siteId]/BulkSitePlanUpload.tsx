'use client'

import { runSafely } from '@/lib/safeAction'
import { useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  getLotsForBulkMatch,
  importBulkSitePlans,
  type BulkImportResult,
  type BulkImportTarget,
  type BulkSkip,
} from './bulkSitePlanActions'
import { matchFilenameToLot, targetForLotNumber, type BulkTarget, type MatchableLot } from './bulkSitePlanParser'

// One lot a file goes to. Combined filenames ("HB_108-109_...") have two.
type TargetRow = BulkTarget & {
  createChecked: boolean // only meaningful when canCreate and no matchedLotId
}

type Row = {
  file: File
  filename: string
  parsedHomeDesign: string | null
  targets: TargetRow[]
  updateHomeDesign: boolean
  error: string | null
  importedAt: string | null
}

type TargetState = 'ready' | 'create' | 'create_unticked' | 'no_match'

function targetState(t: TargetRow): TargetState {
  if (t.matchedLotId) return 'ready'
  if (t.canCreate) return t.createChecked ? 'create' : 'create_unticked'
  return 'no_match'
}

function isActionable(t: TargetRow): boolean {
  const s = targetState(t)
  return s === 'ready' || s === 'create'
}

function toTargetRow(t: BulkTarget): TargetRow {
  return { ...t, createChecked: t.canCreate } // new lots ticked by default
}

const ACCEPT = 'application/pdf,.pdf,image/*'

function rowKey(row: Row, i: number): string {
  return `${row.filename}-${row.file.size}-${i}`
}

function formatAddedDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Australia/Perth' })
}

function sortLotNumbers(list: string[]): string[] {
  return [...new Set(list)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
}

interface Props {
  stageId: string
  siteId: string
}

export default function BulkSitePlanUpload({ stageId, siteId }: Props) {
  const router = useRouter()
  const [lots, setLots] = useState<MatchableLot[]>([])
  // Starts true (not set inside the effect) — this component only ever
  // mounts already needing to load, so there's no synchronous "loading"
  // flip to trigger a cascading render.
  const [lotsLoading, setLotsLoading] = useState(true)
  const [rows, setRows] = useState<Row[]>([])
  const [dragOver, setDragOver] = useState(false)
  const [importing, startImporting] = useTransition()
  const [result, setResult] = useState<BulkImportResult | null>(null)
  const [importProgress, setImportProgress] = useState<{ done: number; total: number } | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // Loads as soon as this mode is mounted — it's only ever rendered while
  // the parent modal (BulkUpdateLotsButton) is already open on "Site Plans".
  useEffect(() => {
    getLotsForBulkMatch(stageId).then((data) => {
      setLots(data)
      setLotsLoading(false)
    })
  }, [stageId])

  const sortedLots = useMemo(
    () => [...lots].sort((a, b) => a.lotNumber.localeCompare(b.lotNumber, undefined, { numeric: true })),
    [lots],
  )

  function addFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList)
    const newRows: Row[] = files.map((file) => {
      const match = matchFilenameToLot(file.name, lots)
      const targets = match.targets.map(toTargetRow)
      return {
        file,
        filename: file.name,
        parsedHomeDesign: match.parsedHomeDesign,
        targets,
        // Ticked by default when a design was parsed and the file will land
        // on at least one lot.
        updateHomeDesign: !!match.parsedHomeDesign && targets.some(isActionable),
        error: null,
        importedAt: null,
      }
    })
    setRows((prev) => [...prev, ...newRows])
    setResult(null)
  }

  function removeRow(index: number) {
    setRows((prev) => prev.filter((_, i) => i !== index))
  }

  function updateTarget(rowIndex: number, targetIndex: number, fn: (t: TargetRow) => TargetRow) {
    setRows((prev) => prev.map((r, i) => {
      if (i !== rowIndex) return r
      const targets = r.targets.map((t, j) => j === targetIndex ? fn(t) : t)
      return { ...r, targets, error: null, updateHomeDesign: r.updateHomeDesign && !!r.parsedHomeDesign && targets.some(isActionable) }
    }))
  }

  function setTargetMatchedLot(rowIndex: number, targetIndex: number, lotId: string | null) {
    updateTarget(rowIndex, targetIndex, (t) => {
      if (lotId) return { ...t, matchedLotId: lotId, skipReason: null }
      // Cleared — fall back to what the filename alone would give (which may
      // be "create new lot" again, or no match).
      if (t.parsedLotNumber == null) return { ...t, matchedLotId: null }
      const fresh = targetForLotNumber(t.parsedLotNumber, lots)
      if (fresh.matchedLotId) {
        // The number does match an existing lot, but the admin cleared it on
        // purpose — leave it unmatched rather than re-selecting it.
        return { ...t, matchedLotId: null, canCreate: false, newLotNumber: null, skipReason: 'no lot selected' }
      }
      return { ...toTargetRow(fresh) }
    })
  }

  function setTargetCreate(rowIndex: number, targetIndex: number, value: boolean) {
    updateTarget(rowIndex, targetIndex, (t) => ({ ...t, createChecked: value }))
  }

  function setAllCreate(value: boolean) {
    setRows((prev) => prev.map((r) => r.importedAt ? r : ({
      ...r,
      targets: r.targets.map((t) => (t.canCreate && !t.matchedLotId) ? { ...t, createChecked: value } : t),
    })))
  }

  function setRowUpdateHomeDesign(index: number, value: boolean) {
    setRows((prev) => prev.map((r, i) => i === index ? { ...r, updateHomeDesign: value } : r))
  }

  function checkAllHomeDesigns(value: boolean) {
    setRows((prev) => prev.map((r) => (r.parsedHomeDesign && r.targets.some(isActionable) && !r.importedAt) ? { ...r, updateHomeDesign: value } : r))
  }

  const pending = rows.filter((r) => !r.importedAt)
  const readyCount = pending.filter((r) => r.targets.some(isActionable)).length
  const anyParsedHomeDesign = pending.some((r) => r.parsedHomeDesign && r.targets.some(isActionable))
  const creatableTargets = pending.flatMap((r) => r.targets).filter((t) => t.canCreate && !t.matchedLotId)
  const allCreateChecked = creatableTargets.length > 0 && creatableTargets.every((t) => t.createChecked)
  const createCount = new Set(creatableTargets.filter((t) => t.createChecked).map((t) => t.parsedLotNumber)).size

  // Why a file-level row is skipped entirely (nothing actionable).
  function skipReasonsFor(r: Row): BulkSkip[] {
    return r.targets.filter((t) => !isActionable(t)).map((t) => ({
      item: t.parsedLotNumber != null ? `Lot ${t.parsedLotNumber} (${r.filename})` : r.filename,
      reason: targetState(t) === 'create_unticked' ? 'new lot not ticked for creation' : (t.skipReason ?? 'no matching lot'),
    }))
  }

  // One importBulkSitePlans call per file, awaited sequentially — not one
  // call with every file batched into a single FormData. A batched request
  // combining several PDFs could exceed Next.js's server-action body size
  // limit, and uploading them all inside one invocation risked the function
  // timeout too. One at a time avoids both, gives real per-file progress,
  // and lets the server see lots created by earlier files (so two files for
  // the same new lot never create it twice).
  function handleImport() {
    const toImport = pending.filter((r) => r.targets.some(isActionable))
    if (toImport.length === 0) return

    // Targets on rows being imported that won't be acted on, plus rows with
    // nothing actionable at all.
    const preSkipped: BulkSkip[] = pending.flatMap(skipReasonsFor)

    startImporting(() => runSafely(async () => {
      const total: BulkImportResult = { lotsMatched: [], lotsCreated: [], plansAttached: 0, homeDesignsUpdated: 0, skipped: [...preSkipped] }
      setImportProgress({ done: 0, total: toImport.length })

      for (const row of toImport) {
        const targets: BulkImportTarget[] = row.targets.filter(isActionable).map((t) =>
          t.matchedLotId ? { lotId: t.matchedLotId } : { createLotNumber: t.parsedLotNumber as number }
        )

        const fd = new FormData()
        fd.set('file', row.file)
        fd.set('site_id', siteId)
        fd.set('stage_id', stageId)
        fd.set('targets', JSON.stringify(targets))
        fd.set('update_home_design', String(row.updateHomeDesign))
        fd.set('home_design', row.parsedHomeDesign ?? '')

        let res: BulkImportResult
        try {
          res = await importBulkSitePlans(fd)
        } catch (e) {
          res = { lotsMatched: [], lotsCreated: [], plansAttached: 0, homeDesignsUpdated: 0, skipped: [{ item: row.filename, reason: e instanceof Error ? e.message : 'request failed' }] }
        }
        total.lotsMatched.push(...res.lotsMatched)
        total.lotsCreated.push(...res.lotsCreated)
        total.plansAttached += res.plansAttached
        total.homeDesignsUpdated += res.homeDesignsUpdated
        total.skipped.push(...res.skipped)

        const rowError = res.skipped.length > 0 ? res.skipped.map((s) => `${s.item}: ${s.reason}`).join('; ') : null
        const now = new Date().toISOString()
        setRows((prev) => prev.map((r) =>
          r.file === row.file ? { ...r, error: rowError, importedAt: res.plansAttached > 0 ? now : null } : r
        ))
        setResult({ ...total, lotsMatched: [...total.lotsMatched], lotsCreated: [...total.lotsCreated], skipped: [...total.skipped] })
        setImportProgress((prev) => prev ? { done: prev.done + 1, total: prev.total } : null)
      }

      setImportProgress(null)
      // Pick up newly created lots for the manual pickers.
      setLots(await getLotsForBulkMatch(stageId))
      router.refresh()
    }))
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-fg-muted">
        Files are matched to lots in this stage by filename (e.g. <code className="text-xs">TLB328_KINGFISH_SITE PLAN_Rev 5.pdf</code>).
        Combined files like <code className="text-xs">HB_108-109_…</code> or <code className="text-xs">MAN_07 &amp; 08_…</code> go to both lots.
        Lots that don&apos;t exist yet can be created. Review the rows below before importing.
      </p>

      {/* Dropzone */}
      <div
        onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragOver(false)
          if (e.dataTransfer.files.length > 0) addFiles(e.dataTransfer.files)
        }}
        className={`rounded-xl border-2 border-dashed px-4 py-8 text-center transition-colors ${
          dragOver ? 'border-green-600 bg-accent-dim' : 'border-border bg-surface-raised'
        }`}
      >
        <p className="text-sm text-fg-muted mb-3">
          {lotsLoading ? 'Loading lots…' : 'Drag and drop PDF or image files here'}
        </p>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ACCEPT}
          disabled={lotsLoading}
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) addFiles(e.target.files)
            e.target.value = ''
          }}
          className="hidden"
        />
        <button
          type="button"
          disabled={lotsLoading}
          onClick={() => fileInputRef.current?.click()}
          className="rounded-lg border border-border bg-surface px-4 py-2 text-sm font-medium text-fg-secondary hover:bg-surface-raised disabled:opacity-50"
        >
          Choose files
        </button>
      </div>

      {/* Preview table */}
      {rows.length > 0 && (
        <div className="rounded-xl border border-border overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="border-b border-border bg-surface-raised text-fg-muted">
                  <th className="text-left font-medium px-3 py-2 whitespace-nowrap">Filename</th>
                  <th className="text-left font-medium px-3 py-2 whitespace-nowrap">Parsed Lot</th>
                  <th className="text-left font-medium px-3 py-2 whitespace-nowrap">Parsed Design</th>
                  <th className="text-left font-medium px-3 py-2 whitespace-nowrap">Matched Lot</th>
                  <th className="text-left font-medium px-3 py-2 whitespace-nowrap">
                    {creatableTargets.length > 0 ? (
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={allCreateChecked}
                          onChange={(e) => setAllCreate(e.target.checked)}
                          className="h-4 w-4 rounded border-border text-accent-fg focus:ring-green-600"
                        />
                        Create all
                      </label>
                    ) : 'Create lot?'}
                  </th>
                  <th className="text-left font-medium px-3 py-2 whitespace-nowrap">
                    {anyParsedHomeDesign ? (
                      <span className="inline-flex items-center gap-1.5">
                        Update design?
                        <button type="button" onClick={() => checkAllHomeDesigns(true)} className="text-accent-fg hover:underline font-normal normal-case">all</button>
                        /
                        <button type="button" onClick={() => checkAllHomeDesigns(false)} className="text-accent-fg hover:underline font-normal normal-case">none</button>
                      </span>
                    ) : 'Update design?'}
                  </th>
                  <th className="text-left font-medium px-3 py-2 whitespace-nowrap">Status</th>
                  <th className="text-left font-medium px-3 py-2 whitespace-nowrap">Date added</th>
                  <th className="px-3 py-2 w-8"></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, i) => {
                  const span = row.targets.length
                  const done = !!row.importedAt
                  return row.targets.map((t, j) => {
                    const state = targetState(t)
                    const first = j === 0
                    const last = j === span - 1
                    return (
                      <tr key={`${rowKey(row, i)}-${j}`} className={last ? 'border-b border-border-subtle last:border-0' : ''}>
                        {first && (
                          <td rowSpan={span} className="px-3 py-2 max-w-[220px] truncate text-fg-secondary align-top" title={row.filename}>
                            {row.filename}
                            {span > 1 && <div className="text-xs text-fg-muted">Same plan → {span} lots</div>}
                          </td>
                        )}
                        <td className="px-3 py-2 text-fg-secondary whitespace-nowrap">{t.parsedLotNumber ?? '—'}</td>
                        {first && (
                          <td rowSpan={span} className="px-3 py-2 text-fg-secondary whitespace-nowrap align-top">{row.parsedHomeDesign ?? '—'}</td>
                        )}
                        <td className="px-3 py-2">
                          <select
                            value={t.matchedLotId ?? ''}
                            onChange={(e) => setTargetMatchedLot(i, j, e.target.value || null)}
                            disabled={done}
                            className="rounded-lg border border-border bg-surface px-2 py-1 text-xs text-fg focus:border-green-600 focus:outline-none focus:ring-1 focus:ring-green-600 max-w-[220px] disabled:opacity-50"
                          >
                            <option value="">{t.canCreate ? `— New lot ${t.newLotNumber} —` : '— No match —'}</option>
                            {sortedLots.map((lot) => (
                              <option key={lot.id} value={lot.id}>
                                Lot {lot.lotNumber} · {lot.stageName}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="px-3 py-2 text-center">
                          {t.canCreate && !t.matchedLotId ? (
                            <input
                              type="checkbox"
                              checked={t.createChecked}
                              disabled={done}
                              onChange={(e) => setTargetCreate(i, j, e.target.checked)}
                              title={`Create lot ${t.newLotNumber}`}
                              className="h-4 w-4 rounded border-border text-accent-fg focus:ring-green-600 disabled:opacity-30"
                            />
                          ) : <span className="text-fg-muted">—</span>}
                        </td>
                        {first && (
                          <td rowSpan={span} className="px-3 py-2 text-center align-top">
                            <input
                              type="checkbox"
                              checked={row.updateHomeDesign}
                              disabled={!row.parsedHomeDesign || !row.targets.some(isActionable) || done}
                              onChange={(e) => setRowUpdateHomeDesign(i, e.target.checked)}
                              className="h-4 w-4 rounded border-border text-accent-fg focus:ring-green-600 disabled:opacity-30"
                            />
                          </td>
                        )}
                        <td className="px-3 py-2 whitespace-nowrap">
                          {done && first && !row.error ? (
                            <span className="text-xs font-medium text-blue-600 dark:text-blue-400">✓ Imported</span>
                          ) : done && first && row.error ? (
                            <span className="text-xs font-medium text-amber-700 dark:text-amber-400" title={row.error}>⚠ Partly imported</span>
                          ) : done ? null : row.error && first ? (
                            <span className="text-xs font-medium text-red-600" title={row.error}>✗ Failed</span>
                          ) : state === 'ready' ? (
                            <span className="text-xs font-medium text-green-700 dark:text-green-400">✓ Ready</span>
                          ) : state === 'create' ? (
                            <span className="text-xs font-medium text-amber-700 dark:text-amber-400">New lot, will be created</span>
                          ) : state === 'create_unticked' ? (
                            <span className="text-xs font-medium text-fg-muted">New lot not ticked — skipped</span>
                          ) : (
                            <span className="text-xs font-medium text-fg-muted" title={t.skipReason ?? undefined}>
                              ✗ {t.skipReason ? `${t.skipReason.charAt(0).toUpperCase()}${t.skipReason.slice(1)}` : 'No match'} — skipped
                            </span>
                          )}
                        </td>
                        {first && (
                          <td rowSpan={span} className="px-3 py-2 whitespace-nowrap text-xs text-fg-muted align-top">
                            {row.importedAt ? formatAddedDate(row.importedAt) : '—'}
                          </td>
                        )}
                        {first && (
                          <td rowSpan={span} className="px-3 py-2 align-top">
                            <button
                              type="button"
                              onClick={() => removeRow(i)}
                              title="Remove"
                              className="text-fg-muted hover:text-red-600"
                            >
                              ✕
                            </button>
                          </td>
                        )}
                      </tr>
                    )
                  })
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={readyCount === 0 || importing}
            onClick={handleImport}
            className="rounded-lg bg-green-700 px-4 py-2 text-sm font-medium text-white hover:bg-green-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {importing
              ? (importProgress ? `Importing ${importProgress.done}/${importProgress.total}…` : 'Importing…')
              : `Import ${readyCount} file${readyCount !== 1 ? 's' : ''}`}
          </button>
          {createCount > 0 && !importing && (
            <span className="text-xs text-amber-700 dark:text-amber-400">{createCount} new lot{createCount !== 1 ? 's' : ''} will be created</span>
          )}
          {(() => {
            const skipCount = pending.filter((r) => !r.targets.some(isActionable)).length
            return skipCount > 0 ? (
              <span className="text-xs text-fg-muted">{skipCount} file{skipCount !== 1 ? 's' : ''} will be skipped</span>
            ) : null
          })()}
        </div>
      )}

      {result && (() => {
        const matched = sortLotNumbers(result.lotsMatched)
        const created = sortLotNumbers(result.lotsCreated)
        const warn = result.skipped.length > 0
        return (
          <div className={`rounded-lg px-3 py-2 text-sm space-y-1 ${warn ? 'bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-300' : 'bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-400'}`}>
            <p><span className="font-medium">Lots matched:</span> {matched.length}{matched.length > 0 && ` (${matched.join(', ')})`}</p>
            <p><span className="font-medium">Lots created:</span> {created.length}{created.length > 0 && ` (${created.join(', ')})`}</p>
            <p>
              <span className="font-medium">Plans attached:</span> {result.plansAttached}
              {result.homeDesignsUpdated > 0 && ` · ${result.homeDesignsUpdated} home design${result.homeDesignsUpdated !== 1 ? 's' : ''} saved`}
            </p>
            <div>
              <span className="font-medium">Skipped:</span> {result.skipped.length}
              {result.skipped.length > 0 && (
                <ul className="mt-1 list-disc pl-5 text-xs">
                  {result.skipped.map((s, k) => <li key={k}>{s.item} — {s.reason}</li>)}
                </ul>
              )}
            </div>
          </div>
        )
      })()}
    </div>
  )
}
