-- Similar listeners: let the app see other people's ratings as totals only.
-- get_weighted_predictions_for_app ran with the caller's rights, and
-- predictions RLS lets each user read only their own rows, so the
-- "similar listeners" evidence only ever held the caller's own ratings.
-- It now runs with the owner's rights, leaves out the caller's own ratings
-- (when signed in), and returns only per-song weighted averages, weights and
-- counts: no user ids, no shapes, and no individual ratings
-- (sample_raters is always NULL).

CREATE OR REPLACE FUNCTION get_weighted_predictions_for_app(
  target_shape JSONB,
  target_content_id UUID DEFAULT NULL,
  app_type_filter TEXT DEFAULT 'entertainment',
  sigma FLOAT DEFAULT 8.0,
  min_weight FLOAT DEFAULT 0.1
)
RETURNS TABLE (
  content_id UUID,
  content_title TEXT,
  content_type TEXT,
  weighted_avg_enjoyment FLOAT,
  total_weight FLOAT,
  rating_count BIGINT,
  sample_raters JSONB
)
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller UUID := auth.uid();
BEGIN
  RETURN QUERY
  WITH weighted_ratings AS (
    SELECT
      p.content_id,
      p.actual_enjoyment,
      shape_weight(shape_distance_for_domain(target_shape, p.user_shape_snapshot,
        CASE WHEN app_type_filter = 'music' THEN 'music' ELSE 'entertainment' END), sigma) AS weight
    FROM predictions p
    WHERE p.actual_enjoyment IS NOT NULL
      AND p.user_shape_snapshot IS NOT NULL
      AND p.user_shape_snapshot != '{}'::jsonb
      AND p.app_type = app_type_filter
      AND (target_content_id IS NULL OR p.content_id = target_content_id)
      AND (caller IS NULL OR p.user_id <> caller)
  )
  SELECT
    wr.content_id,
    c.title AS content_title,
    c.content_type,
    (SUM(wr.actual_enjoyment * wr.weight) / NULLIF(SUM(wr.weight), 0))::float AS weighted_avg_enjoyment,
    SUM(wr.weight)::float AS total_weight,
    COUNT(*) AS rating_count,
    NULL::jsonb AS sample_raters
  FROM weighted_ratings wr
  JOIN content c ON c.id = wr.content_id
  WHERE wr.weight >= min_weight
  GROUP BY wr.content_id, c.title, c.content_type
  HAVING SUM(wr.weight) >= 0.5
  ORDER BY SUM(wr.weight) DESC;
END;
$$ LANGUAGE plpgsql STABLE;

REVOKE ALL ON FUNCTION get_weighted_predictions_for_app(JSONB, UUID, TEXT, FLOAT, FLOAT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION get_weighted_predictions_for_app(JSONB, UUID, TEXT, FLOAT, FLOAT) TO anon, authenticated;
