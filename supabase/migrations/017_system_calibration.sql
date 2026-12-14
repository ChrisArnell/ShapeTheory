-- Whole-system calibration: how well predictions match outcomes across every
-- listener, grouped by formula version (predictions.predictor_version) and by
-- part. Returns totals only: counts, average predicted chance, actual rate and
-- Brier score. No user ids, no songs, no individual ratings.
--
-- Outcome scale matches src/lib/db.ts: actual_enjoyment 8+ = hit (1),
-- 0-2 = miss (0), anything between = fence (0.5).
--
-- Parts:
--   stated     the hit chance shown to the listener (predicted_enjoyment / 100);
--              every rated prediction has one, old or new
--   blend      the calculated blend (probability_calc.blended)
--   claude     Claude's own estimate (probability_calc.components.claude.p)
--   shape      shape match (probability_calc.components.shape.p)
--   listeners  similar listeners (probability_calc.components.listeners.p)
-- Version 'all' combines every version for the stated chance.
--
-- Runs with the owner's rights because predictions RLS lets each user read only
-- their own rows.

CREATE OR REPLACE FUNCTION get_system_calibration(app_type_filter TEXT DEFAULT 'music')
RETURNS TABLE (
  predictor_version TEXT,
  part TEXT,
  rating_count BIGINT,
  listener_count BIGINT,
  avg_predicted FLOAT,
  actual_rate FLOAT,
  brier FLOAT
)
SECURITY DEFINER
SET search_path = public
AS $$
  WITH base AS (
    SELECT
      p.user_id,
      COALESCE(p.predictor_version, 'legacy') AS version,
      CASE
        WHEN p.actual_enjoyment >= 8 THEN 1.0
        WHEN p.actual_enjoyment <= 2 THEN 0.0
        ELSE 0.5
      END::float AS outcome,
      (p.predicted_enjoyment / 100.0)::float AS stated,
      (p.probability_calc->>'blended')::float AS blend,
      (p.probability_calc->'components'->'claude'->>'p')::float AS claude,
      (p.probability_calc->'components'->'shape'->>'p')::float AS shape,
      (p.probability_calc->'components'->'listeners'->>'p')::float AS listeners
    FROM predictions p
    WHERE p.actual_enjoyment IS NOT NULL
      AND p.app_type = app_type_filter
  ),
  long AS (
    SELECT user_id, version, 'stated' AS part, stated AS prob, outcome FROM base
    UNION ALL SELECT user_id, 'all', 'stated', stated, outcome FROM base
    UNION ALL SELECT user_id, version, 'blend', blend, outcome FROM base
    UNION ALL SELECT user_id, version, 'claude', claude, outcome FROM base
    UNION ALL SELECT user_id, version, 'shape', shape, outcome FROM base
    UNION ALL SELECT user_id, version, 'listeners', listeners, outcome FROM base
  )
  SELECT
    l.version AS predictor_version,
    l.part,
    COUNT(*) AS rating_count,
    COUNT(DISTINCT l.user_id) AS listener_count,
    AVG(l.prob)::float AS avg_predicted,
    AVG(l.outcome)::float AS actual_rate,
    AVG((l.prob - l.outcome) ^ 2)::float AS brier
  FROM long l
  WHERE l.prob IS NOT NULL
  GROUP BY l.version, l.part
  ORDER BY l.version, l.part;
$$ LANGUAGE sql STABLE;

REVOKE ALL ON FUNCTION get_system_calibration(TEXT) FROM PUBLIC;
-- Supabase's default privileges grant anon execute on new functions; signed-in only here.
REVOKE EXECUTE ON FUNCTION get_system_calibration(TEXT) FROM anon;
GRANT EXECUTE ON FUNCTION get_system_calibration(TEXT) TO authenticated;
