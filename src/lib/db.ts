import { supabase } from './supabase'

// App types
export type AppType = 'entertainment' | 'music'

// Deduplication: prevent multiple concurrent calls for the same user/app
// This is a client-side optimization - the database also handles concurrent access safely
const pendingAppUserCalls = new Map<string, Promise<string | null>>()

// Get or create app-specific user mapping
// This allows the same auth user to have separate profiles per app
// Uses a SECURITY DEFINER function to atomically create user + mapping (bypasses RLS chicken-and-egg)
export async function getOrCreateAppUser(authUserId: string, appType: AppType = 'entertainment'): Promise<string | null> {
  const cacheKey = `${authUserId}:${appType}`

  // If there's already a pending call for this user/app, return the same promise
  const pendingCall = pendingAppUserCalls.get(cacheKey)
  if (pendingCall) {
    console.log('Deduplicating concurrent getOrCreateAppUser call for:', cacheKey)
    return pendingCall
  }

  // Create the promise and store it
  const promise = (async () => {
    try {
      // First, check if mapping already exists (fast path)
      const { data: existingMapping } = await supabase
        .from('app_user_mappings')
        .select('user_id')
        .eq('auth_user_id', authUserId)
        .eq('app_type', appType)
        .single()

      if (existingMapping) {
        return existingMapping.user_id
      }

      // Get the auth user's email for the new user record
      const { data: authData } = await supabase.auth.getUser()
      const email = authData?.user?.email || null

      // Use the atomic function that bypasses RLS to create both user and mapping
      const { data, error } = await supabase
        .rpc('create_app_user', {
          p_auth_user_id: authUserId,
          p_email: email,
          p_app_type: appType
        })

      if (error) {
        console.error('Error creating app user via RPC:', error)
        return null
      }

      return data
    } finally {
      // Clean up the pending call after completion
      pendingAppUserCalls.delete(cacheKey)
    }
  })()

  pendingAppUserCalls.set(cacheKey, promise)
  return promise
}

// Get user ID for a specific app (returns null if not found)
export async function getAppUserId(authUserId: string, appType: AppType = 'entertainment') {
  const { data } = await supabase
    .from('app_user_mappings')
    .select('user_id')
    .eq('auth_user_id', authUserId)
    .eq('app_type', appType)
    .single()

  return data?.user_id || null
}

// User profile functions
export async function getUserProfile(userId: string, appType: AppType = 'entertainment') {
  const { data, error } = await supabase
    .from('user_profiles')
    .select('display_name, current_mood, mood_updated_at')
    .eq('user_id', userId)
    .eq('app_type', appType)
    .single()

  if (error && error.code !== 'PGRST116') { // PGRST116 = no rows returned
    console.error('Error fetching user profile:', error)
  }

  return data || { display_name: null, current_mood: null }
}

export async function saveUserProfile(
  userId: string,
  updates: { display_name?: string; current_mood?: string },
  appType: AppType = 'entertainment'
) {
  const updateData: any = { ...updates, updated_at: new Date().toISOString() }
  if (updates.current_mood !== undefined) {
    updateData.mood_updated_at = new Date().toISOString()
  }

  const { error } = await supabase
    .from('user_profiles')
    .upsert({
      user_id: userId,
      app_type: appType,
      ...updateData
    }, {
      onConflict: 'user_id,app_type'
    })

  if (error) {
    console.error('Error saving user profile:', error)
    return false
  }
  return true
}

// Get user's full history for Abre context
// How many completed predictions Abre sees one by one. The stats and the
// confidence bands always cover every completed prediction.
export const CHAT_HISTORY_LIMIT = 100

export async function getUserHistoryForChat(userId: string, appType: AppType = 'entertainment') {
  const [pending, completed, stats, profile] = await Promise.all([
    getPendingPredictions(userId, appType),
    getCompletedPredictions(userId, appType, CHAT_HISTORY_LIMIT),
    getPredictionStats(userId, appType),
    getUserProfile(userId, appType)
  ])

  return {
    profile,
    pending,
    completed,
    stats
  }
}

// Get dimension IDs from the database
export async function getDimensions(appType: AppType = 'entertainment') {
  // Map app type to dimension domain
  const domain = appType === 'music' ? 'music' : 'entertainment'

  const { data, error } = await supabase
    .from('dimensions')
    .select('id, name')
    .eq('domain', domain)

  if (error) {
    console.error('Error fetching dimensions:', error)
    return {}
  }

  // Return as name -> id map
  return data.reduce((acc: Record<string, string>, dim) => {
    acc[dim.name] = dim.id
    return acc
  }, {})
}

// Get dimension names for an app type
export async function getDimensionNames(appType: AppType = 'entertainment'): Promise<string[]> {
  const domain = appType === 'music' ? 'music' : 'entertainment'

  const { data, error } = await supabase
    .from('dimensions')
    .select('name')
    .eq('domain', domain)

  if (error) {
    console.error('Error fetching dimension names:', error)
    return []
  }

  return data.map(d => d.name)
}

// Save user shape to database
export async function saveUserShape(
  userId: string,
  dimensions: Record<string, number>,
  appType: AppType = 'entertainment'
) {
  // First, get dimension IDs for this app type
  const dimensionMap = await getDimensions(appType)

  if (Object.keys(dimensionMap).length === 0) {
    console.error('No dimensions found in database for app type:', appType)
    return false
  }

  // Prepare records for upsert
  const records = Object.entries(dimensions).map(([name, value]) => ({
    user_id: userId,
    dimension_id: dimensionMap[name],
    value: value,
    confidence: 0.7, // Initial confidence
    app_type: appType,
    updated_at: new Date().toISOString()
  })).filter(r => r.dimension_id) // Only include dimensions that exist in DB

  if (records.length === 0) {
    console.error('No matching dimensions found')
    return false
  }

  // Upsert (insert or update)
  const { error } = await supabase
    .from('user_shapes')
    .upsert(records, {
      onConflict: 'user_id,dimension_id,app_type'
    })

  if (error) {
    console.error('Error saving user shape:', error)
    return false
  }

  return true
}

// Load user shape from database
export async function loadUserShape(userId: string, appType: AppType = 'entertainment') {
  const { data, error } = await supabase
    .from('user_shapes')
    .select(`
      value,
      confidence,
      dimensions (name)
    `)
    .eq('user_id', userId)
    .eq('app_type', appType)

  if (error) {
    console.error('Error loading user shape:', error)
    return null
  }

  if (!data || data.length === 0) {
    return null
  }

  // Convert to dimensions object
  const dimensions: Record<string, number> = {}
  data.forEach((record: any) => {
    if (record.dimensions?.name) {
      dimensions[record.dimensions.name] = record.value
    }
  })

  return dimensions
}

// Find or create content record, preferring external ID match
export async function findOrCreateContent(
  title: string,
  contentType: string,
  externalId?: string,
  externalSource?: string,
  year?: number,
  metadata?: Record<string, any>,
  appType: AppType = 'entertainment'
) {
  // First, try to find by external ID (most reliable)
  if (externalId && externalSource) {
    const { data: existingByExternal } = await supabase
      .from('content')
      .select('id, title')
      .eq('external_id', externalId)
      .eq('external_source', externalSource)
      .eq('app_type', appType)
      .single()

    if (existingByExternal) {
      return existingByExternal.id
    }
  }

  // Fall back to case-insensitive title match
  const { data: existingByTitle } = await supabase
    .from('content')
    .select('id')
    .ilike('title', title)
    .eq('content_type', contentType)
    .eq('app_type', appType)
    .single()

  if (existingByTitle) {
    // If we have external ID, update the existing record
    if (externalId && externalSource) {
      await supabase
        .from('content')
        .update({ external_id: externalId, external_source: externalSource, year })
        .eq('id', existingByTitle.id)
    }
    return existingByTitle.id
  }

  // Create new content record
  const { data: newContent, error: contentError } = await supabase
    .from('content')
    .insert({
      title,
      content_type: contentType || 'unknown',
      external_id: externalId,
      external_source: externalSource,
      year,
      app_type: appType,
      metadata: metadata || {}
    })
    .select('id')
    .single()

  if (contentError) {
    console.error('Error creating content:', contentError)
    return null
  }

  return newContent.id
}

// Columns added by later migrations. If one isn't there yet, the prediction
// is still saved without it.
const OPTIONAL_PREDICTION_COLUMNS = ['probability_calc', 'predictor_version', 'exploration']

// Save a prediction (commit to watching something)
// predictedEnjoyment is the PRIMARY prediction (user's if user_initiated, AI's otherwise)
// aiPredictedEnjoyment is Abre's prediction when user provides their own
export async function savePrediction(
  userId: string,
  contentTitle: string,
  contentType: string,
  predictedEnjoyment: number,
  userShapeSnapshot: Record<string, number>,
  moodBefore?: string,
  externalId?: string,
  externalSource?: string,
  year?: number,
  aiPredictedEnjoyment?: number,
  appType: AppType = 'entertainment',
  probabilityCalc?: Record<string, any> | null,
  meta?: {
    // Which formula produced the number. Defaults to the calc's version, or
    // 'manual' when there is no calculation.
    predictorVersion?: string
    // True when the song was picked mainly to learn something; false when
    // picked because it should land. Leave undefined when nobody said.
    exploration?: boolean
  }
) {
  // Find or create canonical content record
  const contentId = await findOrCreateContent(
    contentTitle,
    contentType,
    externalId,
    externalSource,
    year,
    undefined,
    appType
  )

  if (!contentId) {
    console.error('Failed to find/create content')
    return null
  }

  // Save prediction with shape snapshot, and the full hit-chance calculation when there is one
  const row: Record<string, any> = {
    user_id: userId,
    content_id: contentId,
    predicted_enjoyment: predictedEnjoyment,
    ai_predicted_enjoyment: aiPredictedEnjoyment,
    user_shape_snapshot: userShapeSnapshot,
    mood_before: moodBefore,
    app_type: appType,
    predicted_at: new Date().toISOString()
  }
  if (probabilityCalc) row.probability_calc = probabilityCalc
  row.predictor_version = meta?.predictorVersion ?? probabilityCalc?.version ?? 'manual'
  if (typeof meta?.exploration === 'boolean') row.exploration = meta.exploration

  let { data: prediction, error } = await supabase
    .from('predictions')
    .insert(row)
    .select('id')
    .single()

  // If the database doesn't have one of the newer columns yet, save without it.
  // The error names one missing column at a time, so keep going until none match.
  for (let attempt = 0; attempt < OPTIONAL_PREDICTION_COLUMNS.length; attempt++) {
    const message = error?.message || ''
    const col = OPTIONAL_PREDICTION_COLUMNS.find(c => c in row && message.includes(c))
    if (!error || !col) break
    console.warn(`${col} column missing; saving prediction without it`)
    delete row[col]
    ;({ data: prediction, error } = await supabase
      .from('predictions')
      .insert(row)
      .select('id')
      .single())
  }

  if (error || !prediction) {
    console.error('Error saving prediction:', error)
    return null
  }

  // Keep Claude's estimate of the song's shape with the song, for later refits.
  if (probabilityCalc?.song_shape) {
    const { error: shapeError } = await supabase
      .from('song_shape_estimates')
      .insert({
        content_id: contentId,
        prediction_id: prediction.id,
        app_type: appType,
        shape: probabilityCalc.song_shape,
        confidence: probabilityCalc.shape_confidence ?? null,
        source: 'claude',
        model: probabilityCalc.model ?? null
      })
    if (shapeError) console.warn('Could not save song shape estimate:', shapeError.message)
  }

  return prediction.id
}

// Per-part calibration: for completed predictions that carry a calculation,
// how well each part (Claude's judgment, shape match, similar listeners, blend)
// predicted the outcome. Returns null if the column isn't there yet.
export async function getComponentCalibration(userId: string, appType: AppType = 'music') {
  const { data, error } = await supabase
    .from('predictions')
    .select('probability_calc, actual_enjoyment')
    .eq('user_id', userId)
    .eq('app_type', appType)
    .not('actual_enjoyment', 'is', null)
    .not('probability_calc', 'is', null)

  if (error) return null
  return summarizeComponentCalibration(data || [])
}

export interface ComponentCalibration {
  part: 'blend' | 'claude' | 'shape' | 'listeners'
  count: number
  avgPredicted: number
  actual: number
  brier: number
}

export function summarizeComponentCalibration(
  rows: { probability_calc: any; actual_enjoyment: number | null }[]
): ComponentCalibration[] {
  const parts: ComponentCalibration['part'][] = ['blend', 'claude', 'shape', 'listeners']
  return parts.map(part => {
    let n = 0, sumP = 0, sumO = 0, sumSq = 0
    for (const r of rows) {
      if (r.actual_enjoyment === null || r.actual_enjoyment === undefined) continue
      const c = r.probability_calc
      const p = part === 'blend' ? c?.blended : c?.components?.[part]?.p
      if (typeof p !== 'number') continue
      const o = outcomeScore(outcomeFromActual(Number(r.actual_enjoyment)))
      n++; sumP += p; sumO += o; sumSq += (p - o) ** 2
    }
    return {
      part,
      count: n,
      avgPredicted: n ? sumP / n : 0,
      actual: n ? sumO / n : 0,
      brier: n ? sumSq / n : 0
    }
  }).filter(c => c.count > 0)
}

// Whole-system calibration across every listener, by formula version and part.
// Totals only (see migration 017). Returns null if the function isn't there yet.
export interface SystemCalibrationRow {
  predictorVersion: string
  part: 'stated' | 'blend' | 'claude' | 'shape' | 'listeners'
  count: number
  listeners: number
  avgPredicted: number
  actual: number
  brier: number
}

export async function getSystemCalibration(appType: AppType = 'music'): Promise<SystemCalibrationRow[] | null> {
  const { data, error } = await supabase.rpc('get_system_calibration', { app_type_filter: appType })
  if (error) {
    console.warn('System calibration unavailable:', error.message)
    return null
  }
  return (data || []).map((r: any) => ({
    predictorVersion: r.predictor_version,
    part: r.part,
    count: Number(r.rating_count),
    listeners: Number(r.listener_count),
    avgPredicted: Number(r.avg_predicted),
    actual: Number(r.actual_rate),
    brier: Number(r.brier)
  }))
}

// Get pending predictions (committed but no outcome yet)
export async function getPendingPredictions(userId: string, appType: AppType = 'entertainment') {
  const { data, error } = await supabase
    .from('predictions')
    .select(`
      id,
      predicted_enjoyment,
      predicted_at,
      mood_before,
      content (
        id,
        title,
        content_type
      )
    `)
    .eq('user_id', userId)
    .eq('app_type', appType)
    .is('actual_enjoyment', null)
    .order('predicted_at', { ascending: false })

  if (error) {
    console.error('Error fetching pending predictions:', error)
    return []
  }

  return data || []
}

// Get completed predictions (with outcomes)
// Ordered newest first: by completion time, then prediction time, then id.
// Pass limit null for every completed prediction.
export async function getCompletedPredictions(
  userId: string,
  appType: AppType = 'entertainment',
  limit: number | null = 20
) {
  let query = supabase
    .from('predictions')
    .select(`
      id,
      predicted_enjoyment,
      actual_enjoyment,
      predicted_at,
      completed_at,
      mood_before,
      mood_after,
      content (
        id,
        title,
        content_type
      )
    `)
    .eq('user_id', userId)
    .eq('app_type', appType)
    .not('actual_enjoyment', 'is', null)
    .order('completed_at', { ascending: false, nullsFirst: false })
    .order('predicted_at', { ascending: false })
    .order('id', { ascending: true })

  if (limit !== null) query = query.limit(limit)

  const { data, error } = await query

  if (error) {
    console.error('Error fetching completed predictions:', error)
    return []
  }

  return data || []
}

// Record actual outcome for a prediction
export async function recordOutcome(
  predictionId: string,
  actualEnjoyment: number,
  moodAfter?: string,
  notes?: string
) {
  const { error } = await supabase
    .from('predictions')
    .update({
      actual_enjoyment: actualEnjoyment,
      mood_after: moodAfter,
      notes: notes,
      completed_at: new Date().toISOString()
    })
    .eq('id', predictionId)

  if (error) {
    console.error('Error recording outcome:', error)
    return false
  }

  return true
}

// ---------------------------------------------------------------------------
// Listener assessments: what each rating teaches.
// One record per rated prediction. The listener's note stays in
// predictions.notes; the record keeps the conversation about the song after
// the rating, word for word, and Claude's short summary of why it hit, missed
// or sat on the fence. The summary is a separate, versioned layer, so it can
// be rewritten from the raw text later.
// ---------------------------------------------------------------------------

export type AssessmentOutcome = 'hit' | 'fence' | 'miss'

export interface AssessmentTurn {
  // 'app' is the outcome message the app sends Abre; 'assistant' is Abre;
  // 'user' is the listener.
  role: 'app' | 'assistant' | 'user'
  content: string
  at: string
}

// Start the record when an outcome is recorded. Returns its id, or null if it
// couldn't be saved (for example, the table isn't there yet).
export async function createAssessment(
  predictionId: string,
  outcome: AssessmentOutcome,
  conversation: AssessmentTurn[]
): Promise<string | null> {
  const { data, error } = await supabase
    .from('prediction_assessments')
    .upsert(
      { prediction_id: predictionId, outcome, conversation, updated_at: new Date().toISOString() },
      { onConflict: 'prediction_id' }
    )
    .select('id')
    .single()

  if (error || !data) {
    console.warn('Could not save assessment:', error?.message)
    return null
  }
  return data.id
}

export async function updateAssessment(
  assessmentId: string,
  patch: {
    conversation?: AssessmentTurn[]
    capture_closed?: boolean
    summary?: string | null
    summary_version?: string
    summary_model?: string
  }
): Promise<boolean> {
  const row: Record<string, any> = { ...patch, updated_at: new Date().toISOString() }
  if ('summary' in patch) row.summarized_at = new Date().toISOString()
  const { error } = await supabase
    .from('prediction_assessments')
    .update(row)
    .eq('id', assessmentId)

  if (error) {
    console.warn('Could not update assessment:', error.message)
    return false
  }
  return true
}

// Delete a prediction (when user dismisses without completing)
export async function deletePrediction(predictionId: string) {
  // Use select() to verify the row exists and we have permission to delete it
  const { data: existing, error: selectError } = await supabase
    .from('predictions')
    .select('id')
    .eq('id', predictionId)
    .single()

  if (selectError || !existing) {
    console.error('Prediction not found or not accessible:', predictionId, selectError)
    return false
  }

  const { error } = await supabase
    .from('predictions')
    .delete()
    .eq('id', predictionId)

  if (error) {
    console.error('Error deleting prediction:', error)
    return false
  }

  // Verify the deletion actually happened
  const { data: stillExists } = await supabase
    .from('predictions')
    .select('id')
    .eq('id', predictionId)
    .single()

  if (stillExists) {
    console.error('Prediction still exists after delete - RLS or trigger may have blocked deletion')
    return false
  }

  return true
}

// Get weighted predictions from similar users for chat context
export async function getWeightedPredictions(
  userShape: Record<string, number>,
  sigma: number = 8.0,
  limit: number = 10,
  appType: AppType = 'entertainment'
) {
  // Call the database function we created (use the app-specific version if available)
  const { data, error } = await supabase
    .rpc('get_weighted_predictions_for_app', {
      target_shape: userShape,
      target_content_id: null,
      app_type_filter: appType,
      sigma: sigma,
      min_weight: 0.1
    })
    .limit(limit)

  if (error) {
    // Fall back to the original function if the new one doesn't exist
    console.error('Error fetching weighted predictions (trying fallback):', error)
    const { data: fallbackData, error: fallbackError } = await supabase
      .rpc('get_weighted_predictions', {
        target_shape: userShape,
        target_content_id: null,
        sigma: sigma,
        min_weight: 0.1
      })
      .limit(limit)

    if (fallbackError) {
      console.error('Fallback also failed:', fallbackError)
      return []
    }
    return fallbackData || []
  }

  return data || []
}

// Get weighted prediction for a specific piece of content
export async function getWeightedPredictionForContent(
  userShape: Record<string, number>,
  contentId: string,
  sigma: number = 8.0
) {
  const { data, error } = await supabase
    .rpc('get_weighted_predictions', {
      target_shape: userShape,
      target_content_id: contentId,
      sigma: sigma,
      min_weight: 0.05
    })
    .single()

  if (error) {
    // No data is okay - might not have predictions for this content
    return null
  }

  return data
}

// Search content by title (with hierarchy)
export async function searchContent(
  query: string,
  contentType?: string,
  limit: number = 10
) {
  let q = supabase
    .from('content')
    .select(`
      id,
      title,
      subtitle,
      content_type,
      year,
      parent_id,
      consensus_shape,
      rating_count
    `)
    .ilike('title', `%${query}%`)
    .order('rating_count', { ascending: false })
    .limit(limit)

  if (contentType) {
    q = q.eq('content_type', contentType)
  }

  const { data, error } = await q

  if (error) {
    console.error('Error searching content:', error)
    return []
  }

  return data || []
}

// Add new content with hierarchy support
export async function addContent(
  title: string,
  contentType: string,
  options?: {
    subtitle?: string
    year?: number
    parentId?: string
    externalId?: string
    externalSource?: string
  }
) {
  const { data, error } = await supabase
    .from('content')
    .insert({
      title,
      content_type: contentType,
      subtitle: options?.subtitle,
      year: options?.year,
      parent_id: options?.parentId,
      external_id: options?.externalId,
      external_source: options?.externalSource
    })
    .select('id')
    .single()

  if (error) {
    console.error('Error adding content:', error)
    return null
  }

  return data.id
}

// Get content with its full hierarchy (e.g., episode → season → show)
export async function getContentWithHierarchy(contentId: string) {
  const { data, error } = await supabase
    .from('content')
    .select(`
      id,
      title,
      subtitle,
      content_type,
      year,
      parent_id,
      consensus_shape,
      rating_count
    `)
    .eq('id', contentId)
    .single()

  if (error || !data) {
    return null
  }

  // Recursively get parents
  const hierarchy = [data]
  let current = data

  while (current.parent_id) {
    const { data: parent } = await supabase
      .from('content')
      .select('*')
      .eq('id', current.parent_id)
      .single()

    if (parent) {
      hierarchy.push(parent)
      current = parent
    } else {
      break
    }
  }

  return hierarchy.reverse() // [show, season, episode]
}

// Get taste buds (other users with shape similarity percentages)
export async function getTasteBuds(
  userId: string,
  userShape: Record<string, number>,
  appType: AppType = 'music'
) {
  const { data, error } = await supabase
    .rpc('get_taste_buds', {
      current_user_id: userId,
      current_shape: userShape,
      app_type_filter: appType
    })

  if (error) {
    console.error('Error fetching taste buds:', error)
    return []
  }

  return data || []
}

// Get user's bud bio
export async function getBudBio(userId: string, appType: AppType = 'music') {
  const { data, error } = await supabase
    .from('user_profiles')
    .select('bud_bio')
    .eq('user_id', userId)
    .eq('app_type', appType)
    .single()

  if (error && error.code !== 'PGRST116') {
    console.error('Error fetching bud bio:', error)
  }

  return data?.bud_bio || null
}

// Save user's bud bio
export async function saveBudBio(userId: string, budBio: string, appType: AppType = 'music') {
  const { error } = await supabase
    .from('user_profiles')
    .upsert({
      user_id: userId,
      app_type: appType,
      bud_bio: budBio,
      updated_at: new Date().toISOString()
    }, {
      onConflict: 'user_id,app_type'
    })

  if (error) {
    console.error('Error saving bud bio:', error)
    return false
  }
  return true
}

// Outcome scale used by Shape Music and the chat apps.
// predicted_enjoyment holds Abre's hit probability (0-100%).
// actual_enjoyment holds the outcome the user tapped: 10 = hit, 5 = fence, 0 = miss.
// Older entertainment rows also have 7, 8 and 9, so anything 8 or above counts as a hit.
export type PredictionOutcome = 'hit' | 'fence' | 'miss'

export function outcomeFromActual(actual: number): PredictionOutcome {
  if (actual >= 8) return 'hit'
  if (actual <= 2) return 'miss'
  return 'fence'
}

// Recency weighting for the hit rate.
// Counted by predictions back, not by days: the most recent completed prediction
// has weight 1, the one before it 0.5^(1/10), and so on, so a prediction
// HIT_RATE_HALF_LIFE back counts half, 20 back a quarter, 50 back about 3%.
export const HIT_RATE_HALF_LIFE = 10

export function outcomeScore(outcome: PredictionOutcome): number {
  return outcome === 'hit' ? 1 : outcome === 'fence' ? 0.5 : 0
}

// Weighted average of values ordered newest first, using the recency weights above.
// A null keeps its place in the order (so later values keep their weight) but is skipped.
export function recencyWeightedAverage(valuesNewestFirst: (number | null)[]): number | null {
  let weighted = 0
  let totalWeight = 0
  valuesNewestFirst.forEach((value, k) => {
    if (value === null || Number.isNaN(value)) return
    const weight = Math.pow(0.5, k / HIT_RATE_HALF_LIFE)
    weighted += weight * value
    totalWeight += weight
  })
  return totalWeight > 0 ? weighted / totalWeight : null
}

function plainAverage(values: (number | null)[]): number | null {
  const present = values.filter((v): v is number => v !== null && !Number.isNaN(v))
  return present.length > 0 ? present.reduce((a, b) => a + b, 0) / present.length : null
}

export interface OutcomeSummary {
  total: number
  hits: number
  fences: number
  misses: number
  effectiveHits: number            // hits + half of fences
  accuracy: number | null          // raw rate: effectiveHits / total
  weightedAccuracy: number | null  // recency-weighted rate, the headline number
  // Calibration: Abre's stated hit chance against what happened.
  // Brier score = mean of (p - o)^2, p = hit chance 0-1, o = 1 hit, 0.5 fence, 0 miss.
  // 0 is perfect; 0.25 is what always saying 50% scores.
  avgPredicted: number | null          // all-time average hit chance, 0-1
  weightedAvgPredicted: number | null  // recency-weighted average hit chance, 0-1
  brier: number | null                 // all-time Brier score
  weightedBrier: number | null         // recency-weighted Brier score
}

export interface ScoredOutcome {
  outcome: PredictionOutcome
  hitProbability: number | null  // Abre's hit chance, 0-100
}

// Summarize outcomes ordered newest first. Every screen and Abre use this,
// so they all report the same numbers.
export function summarizeOutcomes(scoredNewestFirst: ScoredOutcome[]): OutcomeSummary {
  const outcomes = scoredNewestFirst.map(s => s.outcome)
  const total = outcomes.length
  const hits = outcomes.filter(o => o === 'hit').length
  const fences = outcomes.filter(o => o === 'fence').length
  const misses = outcomes.filter(o => o === 'miss').length
  const effectiveHits = hits + fences * 0.5

  const probabilities = scoredNewestFirst.map(s =>
    s.hitProbability === null || s.hitProbability === undefined ? null : s.hitProbability / 100
  )
  const squaredErrors = scoredNewestFirst.map((s, i) => {
    const p = probabilities[i]
    return p === null ? null : Math.pow(p - outcomeScore(s.outcome), 2)
  })

  return {
    total,
    hits,
    fences,
    misses,
    effectiveHits,
    accuracy: total > 0 ? effectiveHits / total : null,
    weightedAccuracy: recencyWeightedAverage(outcomes.map(outcomeScore)),
    avgPredicted: plainAverage(probabilities),
    weightedAvgPredicted: recencyWeightedAverage(probabilities),
    brier: plainAverage(squaredErrors),
    weightedBrier: recencyWeightedAverage(squaredErrors)
  }
}

// Breakdown of the record by Abre's stated hit chance, so Abre can answer
// questions like "how do your 80%+ calls do?" from counts instead of guessing.
export interface ConfidenceBand {
  label: string                    // e.g. "80-100%"
  min: number                      // inclusive, 0-100
  max: number                      // inclusive, 0-100
  total: number
  hits: number
  fences: number
  misses: number
  hitRate: number | null           // (hits + fences / 2) / total
  avgPredicted: number | null      // average stated hit chance in the band, 0-1
}

export const CONFIDENCE_BANDS: { label: string; min: number; max: number }[] = [
  { label: '80-100%', min: 80, max: 100 },
  { label: '60-79%', min: 60, max: 79 },
  { label: '40-59%', min: 40, max: 59 },
  { label: '0-39%', min: 0, max: 39 }
]

export function summarizeByConfidenceBand(scored: ScoredOutcome[]): ConfidenceBand[] {
  return CONFIDENCE_BANDS.map(band => {
    const inBand = scored.filter(s =>
      s.hitProbability !== null && s.hitProbability !== undefined &&
      Math.round(s.hitProbability) >= band.min && Math.round(s.hitProbability) <= band.max
    )
    const hits = inBand.filter(s => s.outcome === 'hit').length
    const fences = inBand.filter(s => s.outcome === 'fence').length
    const misses = inBand.filter(s => s.outcome === 'miss').length
    const total = inBand.length
    return {
      ...band,
      total,
      hits,
      fences,
      misses,
      hitRate: total > 0 ? (hits + fences * 0.5) / total : null,
      avgPredicted: total > 0
        ? inBand.reduce((sum, s) => sum + (s.hitProbability as number), 0) / total / 100
        : null
    }
  })
}

// Get prediction track-record stats for a user, over all completed predictions,
// ordered the same way as getCompletedPredictions.
export async function getPredictionStats(userId: string, appType: AppType = 'entertainment') {
  const { data, error } = await supabase
    .from('predictions')
    .select('actual_enjoyment, predicted_enjoyment, completed_at')
    .eq('user_id', userId)
    .eq('app_type', appType)
    .not('actual_enjoyment', 'is', null)
    .order('completed_at', { ascending: false, nullsFirst: false })
    .order('predicted_at', { ascending: false })
    .order('id', { ascending: true })

  if (error) {
    console.error('Error fetching stats:', error)
    return null
  }

  const scored = (data || []).map(p => ({
    outcome: outcomeFromActual(p.actual_enjoyment),
    hitProbability: p.predicted_enjoyment
  }))
  return {
    ...summarizeOutcomes(scored),
    bands: summarizeByConfidenceBand(scored)
  }
}
