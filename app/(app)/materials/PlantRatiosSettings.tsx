'use client'

import { safeFormAction } from '@/lib/safeAction'
import { useActionState, useState } from 'react'
import { saveGlobalRatios, saveSiteOverride, deleteSiteOverride } from './plant-ratios-actions'
import type { ActionState } from '@/types/actions'

type PotSizeSplit = Record<string, number>

export type RatioRow = {
  id: string
  site_id: string | null
  front_ratio: number
  rear_ratio: number
  pot_size_split: PotSizeSplit
  front_pot_split: PotSizeSplit | null
  rear_pot_split: PotSizeSplit | null
  updated_at: string | null
}

export type SiteOption = { id: string; name: string }

const DEFAULT_FRONT = 2.0
const DEFAULT_REAR = 1.75
const DEFAULT_SMALL_POT = 75
const DEFAULT_LARGE_POT = 25

function potValue(split: PotSizeSplit | null | undefined, key: string, fallback: number): number {
  const v = split?.[key]
  return typeof v === 'number' ? v : fallback
}

// ── Shared ratio + pot split form ─────────────────────────────────────────────

function PotSplitInputs({
  label, smallName, largeName, small, large, onSmallChange, onLargeChange,
}: {
  label: string; smallName: string; largeName: string
  small: number; large: number
  onSmallChange: (v: number) => void; onLargeChange: (v: number) => void
}) {
  const total = Math.round((small + large) * 100) / 100
  return (
    <div>
      <p className="block text-xs font-medium text-fg-muted mb-1">{label}</p>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-xs text-fg-muted mb-1">130/140mm</label>
          <input
            name={smallName} type="number" step="1" min="0" max="100" value={small}
            onChange={(e) => onSmallChange(Number(e.target.value))}
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus:border-green-600 focus:outline-none focus:ring-1 focus:ring-green-600"
          />
        </div>
        <div>
          <label className="block text-xs text-fg-muted mb-1">200mm</label>
          <input
            name={largeName} type="number" step="1" min="0" max="100" value={large}
            onChange={(e) => onLargeChange(Number(e.target.value))}
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus:border-green-600 focus:outline-none focus:ring-1 focus:ring-green-600"
          />
        </div>
      </div>
      <p className={`mt-1 text-xs ${total === 100 ? 'text-fg-muted' : 'text-red-600'}`}>
        Total: {total}%{total !== 100 && ' — must equal 100%'}
      </p>
    </div>
  )
}

function RatioForm({
  action, defaults, submitLabel, onCancel, topSlot,
}: {
  action: (prev: ActionState, formData: FormData) => Promise<ActionState>
  defaults: { front: number; rear: number; frontSmall: number; frontLarge: number; rearSmall: number; rearLarge: number }
  submitLabel: string
  onCancel?: () => void
  topSlot?: React.ReactNode
}) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(safeFormAction(action), null)
  const [frontSmall, setFrontSmall] = useState(defaults.frontSmall)
  const [frontLarge, setFrontLarge] = useState(defaults.frontLarge)
  const [rearSmall, setRearSmall] = useState(defaults.rearSmall)
  const [rearLarge, setRearLarge] = useState(defaults.rearLarge)
  const frontTotal = Math.round((frontSmall + frontLarge) * 100) / 100
  const rearTotal = Math.round((rearSmall + rearLarge) * 100) / 100

  return (
    <form action={formAction} className="space-y-3">
      {topSlot}
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-xs font-medium text-fg-muted mb-1">Front ratio (plants/m²)</label>
          <input
            name="front_ratio" type="number" step="0.01" min="0" defaultValue={defaults.front}
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus:border-green-600 focus:outline-none focus:ring-1 focus:ring-green-600"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-fg-muted mb-1">Rear ratio (plants/m²)</label>
          <input
            name="rear_ratio" type="number" step="0.01" min="0" defaultValue={defaults.rear}
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus:border-green-600 focus:outline-none focus:ring-1 focus:ring-green-600"
          />
        </div>
      </div>

      <PotSplitInputs
        label="Front pot split (%)"
        smallName="front_pot_small" largeName="front_pot_large"
        small={frontSmall} large={frontLarge}
        onSmallChange={setFrontSmall} onLargeChange={setFrontLarge}
      />
      <PotSplitInputs
        label="Rear pot split (%)"
        smallName="rear_pot_small" largeName="rear_pot_large"
        small={rearSmall} large={rearLarge}
        onSmallChange={setRearSmall} onLargeChange={setRearLarge}
      />

      {state?.error && <p className="text-xs text-red-600">{state.error}</p>}

      <div className="flex gap-2">
        <button
          type="submit"
          disabled={pending || frontTotal !== 100 || rearTotal !== 100}
          className="rounded-lg bg-green-700 px-4 py-2 text-sm font-medium text-white hover:bg-green-800 disabled:opacity-50"
        >
          {pending ? 'Saving…' : submitLabel}
        </button>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-fg-muted hover:bg-surface-raised"
          >
            Cancel
          </button>
        )}
      </div>
    </form>
  )
}

// ── Main component ────────────────────────────────────────────────────────────

export default function PlantRatiosSettings({ global, overrides, sites }: {
  global: RatioRow | null
  overrides: RatioRow[]
  sites: SiteOption[]
}) {
  const [addingOverride, setAddingOverride] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)

  const overriddenSiteIds = new Set(overrides.map((o) => o.site_id))
  const availableSites = sites.filter((s) => !overriddenSiteIds.has(s.id))

  async function addOverrideAction(prev: ActionState, formData: FormData): Promise<ActionState> {
    const result = await saveSiteOverride(prev, formData)
    if (!result) setAddingOverride(false)
    return result
  }

  async function editOverrideAction(prev: ActionState, formData: FormData): Promise<ActionState> {
    const result = await saveSiteOverride(prev, formData)
    if (!result) setEditingId(null)
    return result
  }

  return (
    <div className="space-y-5">
      {/* Global default */}
      <div className="rounded-xl border border-border bg-surface p-5">
        <h2 className="text-sm font-semibold text-fg-secondary mb-3">Global default</h2>
        <RatioForm
          action={saveGlobalRatios}
          defaults={{
            front: global?.front_ratio ?? DEFAULT_FRONT,
            rear: global?.rear_ratio ?? DEFAULT_REAR,
            frontSmall: potValue(global?.front_pot_split ?? global?.pot_size_split, '130mm', DEFAULT_SMALL_POT),
            frontLarge: potValue(global?.front_pot_split ?? global?.pot_size_split, '200mm', DEFAULT_LARGE_POT),
            rearSmall: potValue(global?.rear_pot_split ?? global?.pot_size_split, '130mm', DEFAULT_SMALL_POT),
            rearLarge: potValue(global?.rear_pot_split ?? global?.pot_size_split, '200mm', DEFAULT_LARGE_POT),
          }}
          submitLabel="Save defaults"
        />
      </div>

      {/* Site overrides */}
      <div className="rounded-xl border border-border bg-surface p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-fg-secondary">Site overrides</h2>
          {!addingOverride && availableSites.length > 0 && (
            <button
              type="button"
              onClick={() => setAddingOverride(true)}
              className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-fg-muted hover:bg-surface-raised"
            >
              + Add site override
            </button>
          )}
        </div>

        {overrides.length === 0 && !addingOverride && (
          <p className="text-sm text-fg-muted">No site-specific overrides — all sites use the global default.</p>
        )}

        {overrides.map((o) => {
          const site = sites.find((s) => s.id === o.site_id)

          if (editingId === o.id) {
            return (
              <div key={o.id} className="rounded-lg border border-border p-3 bg-surface-raised">
                <p className="text-sm font-medium text-fg-secondary mb-2">{site?.name ?? 'Unknown site'}</p>
                <RatioForm
                  action={editOverrideAction}
                  defaults={{
                    front: o.front_ratio,
                    rear: o.rear_ratio,
                    frontSmall: potValue(o.front_pot_split ?? o.pot_size_split, '130mm', DEFAULT_SMALL_POT),
                    frontLarge: potValue(o.front_pot_split ?? o.pot_size_split, '200mm', DEFAULT_LARGE_POT),
                    rearSmall: potValue(o.rear_pot_split ?? o.pot_size_split, '130mm', DEFAULT_SMALL_POT),
                    rearLarge: potValue(o.rear_pot_split ?? o.pot_size_split, '200mm', DEFAULT_LARGE_POT),
                  }}
                  submitLabel="Save"
                  onCancel={() => setEditingId(null)}
                  topSlot={<input type="hidden" name="site_id" value={o.site_id ?? ''} />}
                />
              </div>
            )
          }

          return (
            <div key={o.id} className="flex items-center justify-between gap-3 rounded-lg border border-border p-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-fg-secondary truncate">{site?.name ?? 'Unknown site'}</p>
                <p className="text-xs text-fg-muted">
                  Front {o.front_ratio} / Rear {o.rear_ratio} · Front pots {potValue(o.front_pot_split ?? o.pot_size_split, '130mm', DEFAULT_SMALL_POT)}%/{potValue(o.front_pot_split ?? o.pot_size_split, '200mm', DEFAULT_LARGE_POT)}% · Rear pots {potValue(o.rear_pot_split ?? o.pot_size_split, '130mm', DEFAULT_SMALL_POT)}%/{potValue(o.rear_pot_split ?? o.pot_size_split, '200mm', DEFAULT_LARGE_POT)}%
                </p>
              </div>
              <div className="flex gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setEditingId(o.id)}
                  className="rounded px-2 py-1 text-xs text-fg-muted hover:bg-surface-raised"
                >
                  Edit
                </button>
                <form action={deleteSiteOverride}>
                  <input type="hidden" name="id" value={o.id} />
                  <button type="submit" className="rounded px-2 py-1 text-xs text-red-600 hover:bg-red-50">
                    Delete
                  </button>
                </form>
              </div>
            </div>
          )
        })}

        {addingOverride && (
          <div className="rounded-lg border border-dashed border-border p-3 bg-surface-raised">
            <RatioForm
              action={addOverrideAction}
              defaults={{ front: DEFAULT_FRONT, rear: DEFAULT_REAR, frontSmall: DEFAULT_SMALL_POT, frontLarge: DEFAULT_LARGE_POT, rearSmall: DEFAULT_SMALL_POT, rearLarge: DEFAULT_LARGE_POT }}
              submitLabel="Add override"
              onCancel={() => setAddingOverride(false)}
              topSlot={
                <div>
                  <label className="block text-xs font-medium text-fg-muted mb-1">Site</label>
                  <select
                    name="site_id" required defaultValue=""
                    className="w-full rounded-lg border border-border px-3 py-2 text-sm text-fg bg-surface focus:border-green-600 focus:outline-none focus:ring-1 focus:ring-green-600"
                  >
                    <option value="" disabled>Select a site…</option>
                    {availableSites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
              }
            />
          </div>
        )}
      </div>
    </div>
  )
}
