-- pre_starts.date defaulted to CURRENT_DATE, which is the UTC date — a pre-start
-- inserted before 8am Perth (UTC+8) without an explicit date landed on yesterday.
-- The app now always sets date = today in Perth on submit; this is the backstop.
ALTER TABLE pre_starts
  ALTER COLUMN date SET DEFAULT (now() AT TIME ZONE 'Australia/Perth')::date;
