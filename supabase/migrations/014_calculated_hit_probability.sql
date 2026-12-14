-- Calculated hit probability (Shape Music)
-- 1. predictions.probability_calc: every input, part, weight and formula version
--    behind a prediction's hit chance, so results can refit the formula later.
-- 2. song_shape_estimates: Claude's estimated 10-dimension shape for each song,
--    one row per estimate, readable by anyone, added by signed-in users.
-- 3. listener_evidence_for_song: other listeners' hit/fence/miss results on a
--    song, weighted by shape closeness. Runs with the owner's rights so it can
--    count other people's ratings, but returns only totals (no names, ids or
--    individual ratings).

ALTER TABLE predictions ADD COLUMN IF NOT EXISTS probability_calc JSONB;

CREATE TABLE IF NOT EXISTS song_shape_estimates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content_id UUID NOT NULL REFERENCES content(id) ON DELETE CASCADE,
  prediction_id UUID REFERENCES predictions(id) ON DELETE SET NULL,
  app_type TEXT NOT NULL DEFAULT 'music',
  shape JSONB NOT NULL,
  confidence REAL,
  source TEXT NOT NULL DEFAULT 'claude',
  model TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_song_shape_estimates_content ON song_shape_estimates(content_id);

ALTER TABLE song_shape_estimates ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Anyone can view song shape estimates" ON song_shape_estimates
  FOR SELECT USING (true);

CREATE POLICY "Signed-in users can add song shape estimates" ON song_shape_estimates
  FOR INSERT TO authenticated WITH CHECK (auth.uid() IS NOT NULL);

-- Lower-case, punctuation to single spaces, trimmed.
CREATE OR REPLACE FUNCTION norm_title(t TEXT)
RETURNS TEXT AS $$
  SELECT btrim(regexp_replace(lower(coalesce(t, '')), '[^a-z0-9]+', ' ', 'g'))
$$ LANGUAGE sql IMMUTABLE;

-- Content titles are stored as "Song - Artist". A song matches when its
-- normalized title equals "song artist", or starts with the song title and
-- contains the artist.
CREATE OR REPLACE FUNCTION listener_evidence_for_song(
  target_shape JSONB,
  song_title TEXT,
  song_artist TEXT DEFAULT NULL,
  exclude_user UUID DEFAULT NULL,
  app_type_filter TEXT DEFAULT 'music',
  sigma FLOAT DEFAULT 8.0
)
RETURNS TABLE (
  matched_songs INT,
  raters INT,
  ratings INT,
  weighted_hits FLOAT,
  weighted_fences FLOAT,
  weighted_misses FLOAT,
  total_weight FLOAT,
  n_eff FLOAT,
  mean_distance FLOAT
)
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  t TEXT := norm_title(song_title);
  a TEXT := norm_title(song_artist);
BEGIN
  IF t = '' THEN
    RETURN QUERY SELECT 0, 0, 0, 0::float, 0::float, 0::float, 0::float, 0::float, NULL::float;
    RETURN;
  END IF;

  RETURN QUERY
  WITH songs AS (
    SELECT c.id
    FROM content c
    WHERE c.app_type = app_type_filter
      AND (
        norm_title(c.title) = btrim(t || ' ' || a)
        OR (
          a <> ''
          AND (norm_title(c.title) = t OR norm_title(c.title) LIKE t || ' %')
          AND position(a IN norm_title(c.title)) > 0
        )
        OR (a = '' AND norm_title(c.title) = t)
      )
  ),
  rated AS (
    SELECT
      p.user_id,
      p.content_id,
      CASE WHEN p.actual_enjoyment >= 8 THEN 'hit'
           WHEN p.actual_enjoyment <= 2 THEN 'miss'
           ELSE 'fence' END AS outcome,
      shape_distance_for_domain(target_shape, p.user_shape_snapshot, 'music') AS dist
    FROM predictions p
    JOIN songs s ON s.id = p.content_id
    WHERE p.actual_enjoyment IS NOT NULL
      AND p.app_type = app_type_filter
      AND p.user_shape_snapshot IS NOT NULL
      AND p.user_shape_snapshot <> '{}'::jsonb
      AND (exclude_user IS NULL OR p.user_id <> exclude_user)
  ),
  weighted AS (
    SELECT r.*, exp(-(r.dist * r.dist) / (2 * sigma * sigma)) AS w FROM rated r
  )
  SELECT
    (SELECT count(*)::int FROM songs),
    count(DISTINCT user_id)::int,
    count(*)::int,
    coalesce(sum(w) FILTER (WHERE outcome = 'hit'), 0)::float,
    coalesce(sum(w) FILTER (WHERE outcome = 'fence'), 0)::float,
    coalesce(sum(w) FILTER (WHERE outcome = 'miss'), 0)::float,
    coalesce(sum(w), 0)::float,
    CASE WHEN coalesce(sum(w * w), 0) > 0 THEN (sum(w) * sum(w) / sum(w * w))::float ELSE 0::float END,
    avg(dist)::float
  FROM weighted;
END;
$$ LANGUAGE plpgsql STABLE;

REVOKE ALL ON FUNCTION listener_evidence_for_song(JSONB, TEXT, TEXT, UUID, TEXT, FLOAT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION listener_evidence_for_song(JSONB, TEXT, TEXT, UUID, TEXT, FLOAT) TO anon, authenticated;
