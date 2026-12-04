import { requireAuth, requireRole } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import QuotesView, { type QuoteRow, type SiteOption, type QuotePreset, type ConversionMap } from './QuotesView'

export const metadata = { title: 'Quotes — Earthcare Landscapes' }

export default async function QuotesPage() {
  const profile = await requireAuth()
  requireRole(profile, 'supervisor')

  const supabase = await createClient()

  // Active sites for the site dropdown
  const { data: sitesRaw } = await supabase
    .from('sites')
    .select('id, name')
    .is('completed_at', null)
    .order('name')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sites: SiteOption[] = (sitesRaw ?? []).map((s: any) => ({ id: s.id, name: s.name }))

  // Quotes — graceful fallback if the table doesn't exist yet
  let quotes: QuoteRow[] = []
  let tableExists = true

  const SECTIONS_SELECT = 'quote_sections(id, name, order_index, override_subtotal, exclude_from_total, quote_line_items(id, description, qty, unit, rate, order_index))'

  try {
    // Try full query with stage_id (requires migration_quote_conversion.sql)
    let { data, error } = await supabase
      .from('quotes')
      .select(`id, site_id, stage_id, reference, description, status, notes, override_total, hide_total, custom_totals, created_at, updated_at, sites(name), stages(name), ${SECTIONS_SELECT}`)
      .order('created_at', { ascending: false })

    // Fall back to simpler query if stage_id column doesn't exist yet
    if (error && error.code !== '42P01' && !error.message?.includes('does not exist')) {
      const fallback = await supabase
        .from('quotes')
        .select(`id, site_id, reference, description, status, notes, override_total, hide_total, custom_totals, created_at, updated_at, sites(name), ${SECTIONS_SELECT}`)
        .order('created_at', { ascending: false })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      data = fallback.data as any
      error = fallback.error
    }

    if (error) {
      if (error.code === '42P01' || error.message?.includes('does not exist')) {
        tableExists = false
      }
    } else {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      quotes = (data ?? []).map((q: any): QuoteRow => ({
        id:          q.id,
        siteId:      q.site_id ?? null,
        siteName:    q.sites?.name ?? null,
        stageId:     q.stage_id ?? null,
        stageName:   q.stages?.name ?? null,
        reference:   q.reference ?? '',
        description: q.description ?? '',
        status:      q.status ?? 'draft',
        // Included sections first, then optional (below-the-total) ones — the
        // builder's total divider relies on that ordering.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        sections: ((q.quote_sections ?? []) as any[])
          .slice()
          .sort((a, b) => Number(!!a.exclude_from_total) - Number(!!b.exclude_from_total) || a.order_index - b.order_index)
          .map((s) => ({
            id:               s.id,
            name:             s.name,
            orderIndex:       s.order_index,
            overrideSubtotal: s.override_subtotal != null ? Number(s.override_subtotal) : null,
            excludeFromTotal: !!s.exclude_from_total,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            items: ((s.quote_line_items ?? []) as any[])
              .slice()
              .sort((a, b) => a.order_index - b.order_index)
              .map((i) => ({
                id:          i.id,
                description: i.description ?? '',
                qty:         Number(i.qty ?? 0),
                unit:        i.unit ?? '',
                rate:        Number(i.rate ?? 0),
                orderIndex:  i.order_index,
              })),
          })),
        notes:        q.notes ?? '',
        createdAt:    q.created_at,
        // Version for save_quote's conflict check — passed back exactly as loaded.
        updatedAt:    q.updated_at ?? null,
        overrideTotal: q.override_total != null ? Number(q.override_total) : null,
        hideTotal:    q.hide_total ?? false,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        customTotals: (Array.isArray(q.custom_totals) ? q.custom_totals : []).map((t: any) => ({
          label:  String(t?.label ?? ''),
          amount: Number(t?.amount) || 0,
        })),
      }))
    }
  } catch {
    tableExists = false
  }

  // Quote templates for the "New quote" picker — graceful fallback if the
  // migration hasn't been run yet.
  let presets: QuotePreset[] = []
  try {
    const { data: presetsRaw, error: presetsError } = await supabase
      .from('quote_presets')
      .select('id, name, description, order_index, quote_preset_sections(name, order_index, exclude_from_total, quote_preset_items(description, qty, unit, rate, order_index))')
      .order('order_index')

    if (!presetsError && presetsRaw) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      presets = (presetsRaw as any[]).map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description ?? null,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        sections: ((p.quote_preset_sections ?? []) as any[])
          .slice()
          .sort((a, b) => Number(!!a.exclude_from_total) - Number(!!b.exclude_from_total) || a.order_index - b.order_index)
          .map((s, sIdx) => ({
            name: s.name,
            orderIndex: sIdx,
            excludeFromTotal: !!s.exclude_from_total,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            items: ((s.quote_preset_items ?? []) as any[])
              .slice()
              .sort((a, b) => a.order_index - b.order_index)
              .map((i, iIdx) => ({
                description: i.description ?? '',
                qty:         Number(i.qty ?? 0),
                unit:        i.unit ?? '',
                rate:        Number(i.rate ?? 0),
                orderIndex:  iIdx,
              })),
          })),
      }))
    }
  } catch {
    presets = []
  }

  const isAdmin = profile.role === 'admin'
  const canEdit = isAdmin || profile.role === 'supervisor'

  // Fetch conversion data — which quotes have been converted to extra jobs
  const conversions: ConversionMap = {}
  try {
    const { data: convertedJobs } = await supabase
      .from('extra_jobs')
      .select('id, source_quote_id, stages!inner(id, name, site_id)')
      .not('source_quote_id', 'is', null)

    if (convertedJobs) {
      for (const j of convertedJobs) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const stage = Array.isArray(j.stages) ? (j.stages as any)[0] : (j.stages as any)
        if (j.source_quote_id && stage) {
          conversions[j.source_quote_id] = {
            extraJobId: j.id,
            stageName:  stage.name,
            siteId:     stage.site_id,
            stageId:    stage.id,
          }
        }
      }
    }
  } catch {
    // source_quote_id column doesn't exist yet — migration not run
  }

  return (
    <div className="min-h-screen bg-bg">
      <div className="mx-auto max-w-5xl px-4 py-6 space-y-5">
        <QuotesView
          initialQuotes={quotes}
          sites={sites}
          presets={presets}
          canEdit={canEdit}
          isAdmin={isAdmin}
          tableExists={tableExists}
          initialConversions={conversions}
        />
      </div>
    </div>
  )
}
