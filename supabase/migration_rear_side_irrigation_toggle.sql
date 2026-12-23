-- Quant sheets: "Include rear & side irrigation" tick box.
--
-- 1. lot_quotes.include_rear_side_irrigation — one tick box per lot per quant
--    sheet (Estimate and Final separately). Defaults to true, so every
--    existing lot is unchanged.
-- 2. quote_template_items.is_rear_side_irrigation — marks the template
--    item(s) the tick box controls. Only "Rear & Side Irrigation" in the
--    "Rear & Side Lot" section.
-- 3. lot_quote_items.held_quantity — while unticked, the marked item is saved
--    with quantity 0 (so every total counts it as $0) and its real quantity
--    is kept here, so re-ticking restores it. NULL whenever ticked.

ALTER TABLE lot_quotes
  ADD COLUMN IF NOT EXISTS include_rear_side_irrigation boolean NOT NULL DEFAULT true;

ALTER TABLE quote_template_items
  ADD COLUMN IF NOT EXISTS is_rear_side_irrigation boolean NOT NULL DEFAULT false;

ALTER TABLE lot_quote_items
  ADD COLUMN IF NOT EXISTS held_quantity numeric(10,3);

UPDATE quote_template_items i
SET is_rear_side_irrigation = true
FROM quote_template_sections s
WHERE s.id = i.section_id
  AND s.name = 'Rear & Side Lot'
  AND i.name = 'Rear & Side Irrigation';

-- Check: should return exactly one row.
SELECT i.id, s.name AS section, i.name, i.unit, i.unit_price, i.is_rear_side_irrigation
FROM quote_template_items i
JOIN quote_template_sections s ON s.id = i.section_id
WHERE i.is_rear_side_irrigation;

-- Reload the PostgREST schema cache so the API sees the new columns.
NOTIFY pgrst, 'reload schema';
