-- =============================================================================
-- Earthcare Landscapes — Migration: atomic quote save (save_quote)
--
-- Saves a quote, its sections and its line items in ONE transaction, and
-- refuses the save if someone else saved the quote since it was loaded.
--
-- Replaces saveQuote's old update-then-delete-all-then-reinsert, which:
--   - could leave a quote with missing sections if a save failed partway
--   - gave every section and line a new id on every save
--
-- Same pattern as save_extra_job_lines (migration_extra_job_sections.sql):
--   - Row lock on the quote, then a version check: quotes.updated_at (bumped
--     by the quotes_updated_at trigger on every update) must match the value
--     the page loaded, or the save fails with SQLSTATE 40001
--   - Existing sections / lines are updated in place by id; new ones are
--     inserted; ones missing from the payload are deleted
--   - p_quote_id = null creates a new quote (no version check)
--
-- p_quote:    { "site_id", "stage_id", "reference", "description", "status",
--               "notes", "override_total", "hide_total", "custom_totals" }
-- p_sections: JSON array, in display order, of
--             { "id": uuid|null, "name", "override_subtotal",
--               "exclude_from_total",
--               "items": [{ "id": uuid|null, "description", "qty", "unit",
--                           "rate" }] }
--
-- Returns { "id", "updated_at", "sections": [{ "id", "item_ids": [...] }] }
-- with ids in the same order as p_sections / items.
--
-- SECURITY INVOKER (the default), so RLS still applies: only supervisor and
-- admin can read or write quotes, quote_sections and quote_line_items.
--
-- Run in Supabase SQL Editor → New query. Safe to run more than once.
-- =============================================================================

-- Some quote columns were added outside the migration files. Check they are
-- the types this function writes before creating it — stops here with a
-- clear message (and changes nothing) if any differ.
DO $$
DECLARE
  r      record;
  v_type text;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('quotes',         'notes',              'text'),
      ('quotes',         'override_total',     'numeric'),
      ('quotes',         'hide_total',         'boolean'),
      ('quotes',         'custom_totals',      'jsonb'),
      ('quotes',         'updated_at',         'timestamp with time zone'),
      ('quote_sections', 'override_subtotal',  'numeric'),
      ('quote_sections', 'exclude_from_total', 'boolean')
    ) AS t(tbl, col, typ)
  LOOP
    SELECT data_type INTO v_type
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = r.tbl AND column_name = r.col;
    IF v_type IS DISTINCT FROM r.typ THEN
      RAISE EXCEPTION 'save_quote: expected %.% to be %, found %',
        r.tbl, r.col, r.typ, COALESCE(v_type, 'no such column');
    END IF;
  END LOOP;
END $$;


CREATE OR REPLACE FUNCTION save_quote(
  p_quote_id            uuid,
  p_expected_updated_at timestamptz,
  p_quote               jsonb,
  p_sections            jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_quote_id        uuid := p_quote_id;
  v_current         timestamptz;
  v_updated_at      timestamptz;
  v_status          text := COALESCE(p_quote->>'status', 'draft');
  v_custom_totals   jsonb := COALESCE(p_quote->'custom_totals', '[]'::jsonb);
  v_section         jsonb;
  v_section_id      uuid;
  v_section_index   integer := 0;
  v_item            jsonb;
  v_item_id         uuid;
  v_item_index      integer;
  v_rows            integer;
  v_kept_sections   uuid[] := '{}';
  v_kept_items      uuid[] := '{}';
  v_item_ids        jsonb;
  v_result_sections jsonb := '[]'::jsonb;
BEGIN
  IF jsonb_typeof(p_sections) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid section data.' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_custom_totals) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid custom total data.' USING ERRCODE = '22023';
  END IF;
  IF v_status NOT IN ('draft', 'sent', 'accepted') THEN
    RAISE EXCEPTION 'Invalid quote status.' USING ERRCODE = '22023';
  END IF;

  -- ── Quote row ──────────────────────────────────────────────────────────────
  IF v_quote_id IS NULL THEN
    INSERT INTO quotes
      (site_id, stage_id, reference, description, status, notes,
       override_total, hide_total, custom_totals, created_by)
    VALUES (
      NULLIF(p_quote->>'site_id', '')::uuid,
      NULLIF(p_quote->>'stage_id', '')::uuid,
      COALESCE(p_quote->>'reference', ''),
      COALESCE(p_quote->>'description', ''),
      v_status,
      COALESCE(p_quote->>'notes', ''),
      NULLIF(p_quote->>'override_total', '')::numeric,
      COALESCE((p_quote->>'hide_total')::boolean, false),
      v_custom_totals,
      auth.uid()
    )
    RETURNING id INTO v_quote_id;
  ELSE
    -- Row lock: a second save waits here, then fails the version check.
    SELECT updated_at INTO v_current
    FROM quotes
    WHERE id = v_quote_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Quote not found, or you do not have permission to edit it.'
        USING ERRCODE = '42501';
    END IF;

    IF v_current IS DISTINCT FROM p_expected_updated_at THEN
      RAISE EXCEPTION 'Someone else saved this quote since you opened it.'
        USING ERRCODE = '40001';
    END IF;

    UPDATE quotes SET
      site_id        = NULLIF(p_quote->>'site_id', '')::uuid,
      stage_id       = NULLIF(p_quote->>'stage_id', '')::uuid,
      reference      = COALESCE(p_quote->>'reference', ''),
      description    = COALESCE(p_quote->>'description', ''),
      status         = v_status,
      notes          = COALESCE(p_quote->>'notes', ''),
      override_total = NULLIF(p_quote->>'override_total', '')::numeric,
      hide_total     = COALESCE((p_quote->>'hide_total')::boolean, false),
      custom_totals  = v_custom_totals
    WHERE id = v_quote_id;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'Quote not found, or you do not have permission to edit it.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- ── Sections and line items ────────────────────────────────────────────────
  FOR v_section IN SELECT value FROM jsonb_array_elements(p_sections) LOOP
    v_section_id := NULLIF(v_section->>'id', '')::uuid;
    v_rows := 0;

    IF v_section_id IS NOT NULL THEN
      UPDATE quote_sections SET
        name               = COALESCE(v_section->>'name', ''),
        order_index        = v_section_index,
        override_subtotal  = NULLIF(v_section->>'override_subtotal', '')::numeric,
        exclude_from_total = COALESCE((v_section->>'exclude_from_total')::boolean, false)
      WHERE id = v_section_id AND quote_id = v_quote_id;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
    END IF;

    IF v_rows = 0 THEN
      INSERT INTO quote_sections
        (quote_id, name, order_index, override_subtotal, exclude_from_total)
      VALUES (
        v_quote_id,
        COALESCE(v_section->>'name', ''),
        v_section_index,
        NULLIF(v_section->>'override_subtotal', '')::numeric,
        COALESCE((v_section->>'exclude_from_total')::boolean, false)
      )
      RETURNING id INTO v_section_id;
    END IF;

    v_kept_sections := v_kept_sections || v_section_id;
    v_item_ids   := '[]'::jsonb;
    v_item_index := 0;

    FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(v_section->'items', '[]'::jsonb)) LOOP
      v_item_id := NULLIF(v_item->>'id', '')::uuid;
      v_rows := 0;

      IF v_item_id IS NOT NULL THEN
        -- A line can move between sections of the same quote, never from
        -- another quote.
        UPDATE quote_line_items SET
          section_id  = v_section_id,
          description = COALESCE(v_item->>'description', ''),
          qty         = (v_item->>'qty')::numeric,
          unit        = COALESCE(v_item->>'unit', ''),
          rate        = (v_item->>'rate')::numeric,
          order_index = v_item_index
        WHERE id = v_item_id
          AND section_id IN (SELECT id FROM quote_sections WHERE quote_id = v_quote_id);
        GET DIAGNOSTICS v_rows = ROW_COUNT;
      END IF;

      IF v_rows = 0 THEN
        INSERT INTO quote_line_items
          (section_id, description, qty, unit, rate, order_index)
        VALUES (
          v_section_id,
          COALESCE(v_item->>'description', ''),
          (v_item->>'qty')::numeric,
          COALESCE(v_item->>'unit', ''),
          (v_item->>'rate')::numeric,
          v_item_index
        )
        RETURNING id INTO v_item_id;
      END IF;

      v_kept_items := v_kept_items || v_item_id;
      v_item_ids   := v_item_ids || jsonb_build_array(v_item_id);
      v_item_index := v_item_index + 1;
    END LOOP;

    v_result_sections := v_result_sections
      || jsonb_build_array(jsonb_build_object('id', v_section_id, 'item_ids', v_item_ids));
    v_section_index := v_section_index + 1;
  END LOOP;

  -- Remove lines and sections that are no longer in the quote.
  DELETE FROM quote_line_items li
  USING quote_sections s
  WHERE li.section_id = s.id
    AND s.quote_id = v_quote_id
    AND NOT (li.id = ANY (v_kept_items));

  DELETE FROM quote_sections
  WHERE quote_id = v_quote_id
    AND NOT (id = ANY (v_kept_sections));

  SELECT updated_at INTO v_updated_at FROM quotes WHERE id = v_quote_id;

  RETURN jsonb_build_object(
    'id',         v_quote_id,
    'updated_at', v_updated_at,
    'sections',   v_result_sections
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION save_quote(uuid, timestamptz, jsonb, jsonb) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION save_quote(uuid, timestamptz, jsonb, jsonb) TO authenticated;

-- Make PostgREST pick up the new function straight away.
NOTIFY pgrst, 'reload schema';

-- =============================================================================
-- END OF MIGRATION
-- =============================================================================
