-- Capture what each rating teaches, and label every prediction for later scoring.
--
-- 1. predictions.predictor_version: which formula produced the number.
--    New predictions copy it from probability_calc.version (today 'hp-v1');
--    predictions made without a calculation are labeled 'manual'.
--    Existing rows: the calc's version where there is one, else 'legacy'
--    (made before versioning; the number came straight from Claude or the user).
-- 2. predictions.exploration: true when Abre picked the song mainly to learn
--    something (an uncertain pick or a test of the shape's edge), false when
--    picked because it should land. NULL on rows made before this flag existed,
--    because nobody recorded the intent then.
-- 3. prediction_assessments: one record per rated prediction, in layers.
--    Raw: the conversation about the song after the rating, kept verbatim
--    (the listener's note itself stays in predictions.notes).
--    Summary: Claude's short account of why it hit, missed or sat on the fence,
--    in its own columns with a version, so it can be rewritten from the raw text.
--    Dimension tags are not stored yet. When they are, they go in their own
--    table keyed by assessment and tagger version, so a change to the
--    dimensions re-runs the tagging over the raw text without losing history.

ALTER TABLE predictions ADD COLUMN IF NOT EXISTS predictor_version TEXT;
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS exploration BOOLEAN;

UPDATE predictions
SET predictor_version = COALESCE(probability_calc->>'version', 'legacy')
WHERE predictor_version IS NULL;

CREATE INDEX IF NOT EXISTS idx_predictions_predictor_version ON predictions(predictor_version);

CREATE TABLE IF NOT EXISTS prediction_assessments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  prediction_id UUID NOT NULL UNIQUE REFERENCES predictions(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('hit', 'fence', 'miss')),
  -- [{ "role": "app" | "assistant" | "user", "content": "...", "at": "ISO time" }]
  conversation JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- true once the conversation moved off this song and capture stopped
  capture_closed BOOLEAN NOT NULL DEFAULT false,
  summary TEXT,
  summary_version TEXT,
  summary_model TEXT,
  summarized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE prediction_assessments ENABLE ROW LEVEL SECURITY;

-- Same rule as predictions: a listener sees and changes only assessments of
-- their own predictions (via their app user mapping).
CREATE POLICY "Users can view own assessments" ON prediction_assessments
  FOR SELECT USING (EXISTS (
    SELECT 1 FROM predictions p
    JOIN app_user_mappings m ON m.user_id = p.user_id
    WHERE p.id = prediction_assessments.prediction_id AND m.auth_user_id = auth.uid()
  ));

CREATE POLICY "Users can add own assessments" ON prediction_assessments
  FOR INSERT WITH CHECK (EXISTS (
    SELECT 1 FROM predictions p
    JOIN app_user_mappings m ON m.user_id = p.user_id
    WHERE p.id = prediction_assessments.prediction_id AND m.auth_user_id = auth.uid()
  ));

CREATE POLICY "Users can update own assessments" ON prediction_assessments
  FOR UPDATE USING (EXISTS (
    SELECT 1 FROM predictions p
    JOIN app_user_mappings m ON m.user_id = p.user_id
    WHERE p.id = prediction_assessments.prediction_id AND m.auth_user_id = auth.uid()
  )) WITH CHECK (EXISTS (
    SELECT 1 FROM predictions p
    JOIN app_user_mappings m ON m.user_id = p.user_id
    WHERE p.id = prediction_assessments.prediction_id AND m.auth_user_id = auth.uid()
  ));

CREATE POLICY "Users can delete own assessments" ON prediction_assessments
  FOR DELETE USING (EXISTS (
    SELECT 1 FROM predictions p
    JOIN app_user_mappings m ON m.user_id = p.user_id
    WHERE p.id = prediction_assessments.prediction_id AND m.auth_user_id = auth.uid()
  ));
