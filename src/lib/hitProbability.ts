// Calculated hit probability for Shape Music.
//
// Every suggested song gets a hit chance built from up to three parts:
//   1. Claude's judgment: the model's own read of the song against the listener.
//   2. Shape match: Claude estimates the song's 10-dimension shape; the app turns
//      the distance between that shape and the listener's shape into a probability.
//   3. Similar listeners: other listeners' hit/fence/miss results on the same song,
//      weighted by how close their shape was to this listener's.
// The parts are blended by weights that move toward the data as evidence grows.
// Every input, part, weight and the formula version is saved on the prediction
// (predictions.probability_calc), so results can later refit the parameters.
//
// This file has no imports so it runs the same on the server and in the browser.

export const FORMULA_VERSION = 'hp-v1'

export const MUSIC_DIMENSIONS = [
  'energy',
  'complexity',
  'lyrical_depth',
  'nostalgia',
  'rawness',
  'emotional_intensity',
  'groove',
  'experimentation',
  'authenticity',
  'atmosphere',
] as const

// What each dimension means when it describes a song (1 to 10).
export const SONG_DIMENSION_GUIDE: Record<string, string> = {
  energy: '1 calm/ambient ... 10 very high energy',
  complexity: '1 simple ... 10 musically complex/technical',
  lyrical_depth: "1 instrumental or lyrics don't matter ... 10 poetic, meaningful lyrics are central",
  nostalgia: '1 contemporary/novel sound ... 10 familiar, classic, era-evoking sound',
  rawness: '1 highly polished production ... 10 raw/unpolished',
  emotional_intensity: '1 subtle/light ... 10 emotionally intense',
  groove: '1 little rhythm/danceability ... 10 strongly rhythmic/danceable',
  experimentation: '1 conventional ... 10 experimental/avant-garde',
  authenticity: '1 manufactured/commercial feel ... 10 strong sense of artist authenticity',
  atmosphere: '1 dry/direct ... 10 atmospheric/immersive soundscape',
}

// Shape match: p = 1 / (1 + exp(-(intercept + slope * distance))), distance is
// Euclidean over the 10 dimensions. Fitted 2026-12-14 on 111 completed music
// predictions (5 listeners), using song shapes Claude estimated without seeing
// the outcomes. Fence counted as half a hit.
export const SHAPE_MATCH_PARAMS = {
  intercept: 2.164,
  slope: -0.157,
  fittedOn: 111,
  fittedAt: '2026-12-14',
}

// Blend weights, in "how many ratings is this worth" units.
// Claude's judgment counts as 3 ratings; shape match as up to 2, scaled by
// Claude's confidence in its song shape; similar listeners count as their
// effective number of ratings. On the backfill, judgment 3 + shape 2*confidence
// scored best of the simple blends tried (Brier 0.155 vs 0.161 for judgment alone).
export const BLEND_WEIGHTS = {
  claude: 3,
  shapeMax: 2,
}

// Similar-listener smoothing: ratings are pulled toward the shape-match
// probability (or 0.69, the overall hit rate, when there is no shape) as if
// it were this many extra ratings. Few ratings barely move the number.
export const LISTENER_PRIOR_STRENGTH = 2
export const OVERALL_HIT_RATE = 0.69
export const LISTENER_SIGMA = 8

const P_MIN = 0.02
const P_MAX = 0.98

export type Shape = Record<string, number>

export interface ListenerEvidence {
  matched_songs: number
  raters: number
  ratings: number
  weighted_hits: number
  weighted_fences: number
  weighted_misses: number
  total_weight: number
  n_eff: number
  mean_distance: number | null
}

export interface ProbabilityCalc {
  version: string
  model?: string
  computed_at: string
  user_shape: Shape
  song_shape: Shape | null
  shape_confidence: number | null
  components: {
    claude: { p: number } | null
    shape: {
      p: number
      distance: number
      diffs: Shape
      params: typeof SHAPE_MATCH_PARAMS
    } | null
    listeners: {
      p: number
      prior: number
      prior_strength: number
      sigma: number
      evidence: ListenerEvidence
    } | null
  }
  weights: { claude: number; shape: number; listeners: number }
  blended: number
  // When the user gave their own number, it stays the headline; the blend is the app's.
  user_probability: number | null
  notes: string[]
  // Why the song was picked (set by the chat route): exploration = picked
  // mainly to learn something. Not part of the formula.
  selection?: { exploration: boolean; reason: string | null }
  // Whether Claude looked the song up on the web first (set by the chat
  // route, see songSearch.ts). Not part of the formula.
  search?: {
    version: string
    used: boolean
    confidence_before: number | null
    queries: { query: string; completed: boolean; error: string | null }[]
    reply_searches: number
    low_knowledge_max: number
  }
  // Prognostic split of the blend (set by the chat route, see decomposePrognosis).
  // For the record only: never shown to the listener. Not part of the formula.
  prognosis?: Prognosis | null
}

const clamp01 = (p: number) => Math.min(P_MAX, Math.max(P_MIN, p))

export function cleanShape(raw: unknown): Shape | null {
  if (!raw || typeof raw !== 'object') return null
  const out: Shape = {}
  for (const dim of MUSIC_DIMENSIONS) {
    const v = Number((raw as Record<string, unknown>)[dim])
    if (!Number.isFinite(v)) return null
    out[dim] = Math.min(10, Math.max(1, v))
  }
  return out
}

export function shapeDistance(user: Shape, song: Shape) {
  const diffs: Shape = {}
  let sum = 0
  for (const dim of MUSIC_DIMENSIONS) {
    const d = (song[dim] ?? 5) - (user[dim] ?? 5)
    diffs[dim] = d
    sum += d * d
  }
  return { distance: Math.sqrt(sum), diffs }
}

export function shapeMatchProbability(distance: number) {
  const z = SHAPE_MATCH_PARAMS.intercept + SHAPE_MATCH_PARAMS.slope * distance
  return clamp01(1 / (1 + Math.exp(-z)))
}

export function listenerProbability(e: ListenerEvidence, prior: number) {
  const score = e.weighted_hits + 0.5 * e.weighted_fences
  return clamp01((score + LISTENER_PRIOR_STRENGTH * prior) / (e.total_weight + LISTENER_PRIOR_STRENGTH))
}

export function calculateHitProbability(input: {
  userShape: Shape
  songShape: Shape | null
  shapeConfidence: number | null
  claudeProbability: number | null // 0-100
  listeners: ListenerEvidence | null
  userProbability?: number | null // 0-100, when the user made the call
}): ProbabilityCalc {
  const notes: string[] = []
  const conf = input.shapeConfidence == null || !Number.isFinite(input.shapeConfidence)
    ? null
    : Math.min(1, Math.max(0, input.shapeConfidence))

  const claude = input.claudeProbability != null && Number.isFinite(input.claudeProbability)
    ? { p: clamp01(input.claudeProbability / 100) }
    : null
  if (!claude) notes.push('no Claude judgment')

  let shape: ProbabilityCalc['components']['shape'] = null
  if (input.songShape) {
    const { distance, diffs } = shapeDistance(input.userShape, input.songShape)
    shape = { p: shapeMatchProbability(distance), distance, diffs, params: SHAPE_MATCH_PARAMS }
  } else {
    notes.push('no song shape')
  }

  let listeners: ProbabilityCalc['components']['listeners'] = null
  if (input.listeners && input.listeners.total_weight > 0) {
    const prior = shape ? shape.p : OVERALL_HIT_RATE
    listeners = {
      p: listenerProbability(input.listeners, prior),
      prior,
      prior_strength: LISTENER_PRIOR_STRENGTH,
      sigma: LISTENER_SIGMA,
      evidence: input.listeners,
    }
  } else {
    notes.push(input.listeners ? 'no other listener has rated this song' : 'listener data unavailable')
  }

  const weights = {
    claude: claude ? BLEND_WEIGHTS.claude : 0,
    shape: shape ? BLEND_WEIGHTS.shapeMax * (conf ?? 0.5) : 0,
    listeners: listeners ? Math.max(0, input.listeners!.n_eff) : 0,
  }
  const total = weights.claude + weights.shape + weights.listeners
  const blended = total > 0
    ? ((claude?.p ?? 0) * weights.claude + (shape?.p ?? 0) * weights.shape + (listeners?.p ?? 0) * weights.listeners) / total
    : OVERALL_HIT_RATE
  if (total === 0) notes.push('no parts available; used the overall hit rate')

  return {
    version: FORMULA_VERSION,
    computed_at: new Date().toISOString(),
    user_shape: input.userShape,
    song_shape: input.songShape,
    shape_confidence: conf,
    components: { claude, shape, listeners },
    weights,
    blended: Math.round(clamp01(blended) * 1000) / 1000,
    user_probability: input.userProbability ?? null,
    notes,
  }
}

// One line for the prompt and the UI: "Claude 80 · shape 74 · listeners 65 (2.1 ratings)".
export function describeCalc(c: ProbabilityCalc): string {
  const parts: string[] = []
  const pct = (p: number) => Math.round(p * 100)
  if (c.components.claude) parts.push(`Claude ${pct(c.components.claude.p)}`)
  if (c.components.shape) parts.push(`shape ${pct(c.components.shape.p)}`)
  if (c.components.listeners) {
    parts.push(`listeners ${pct(c.components.listeners.p)} (${c.components.listeners.evidence.n_eff.toFixed(1)} ratings)`)
  }
  if (c.search?.used) parts.push('looked up')
  return parts.join(' · ')
}

// ---------------------------------------------------------------------------
// Prognostic split (version pg-v1)
//
// Splits each calculated hit chance into a prognostic part and two modifiers,
// so the parts can be scored separately once outcomes come in:
//   general appeal  G: Claude's estimate of the hit chance for an average listener
//                      (0-100, no knowledge of this listener).
//   shape modifier:    how far everything about THIS listener (Claude's read of
//                      them, the shape match, similar listeners) moves the chance
//                      away from G, with mood and context left out.
//   context modifier:  how far the listener's current mood or stated situation
//                      moves it on top of that. Null when none is known.
// The modifiers are additive in log-odds, so
//   logit(final) = logit(G) + shape.logit + context.logit   (exactly)
// where final is the blend before rounding (calc.blended is it rounded to 0.001).
// Mood and context only reach the blend through Claude's judgment, so the blend
// without context is the same blend with Claude's judgment swapped for its
// judgment without context. Point deltas are stored too, for reading.
// Nothing here changes the hit chance itself.
// ---------------------------------------------------------------------------

export const PROGNOSIS_VERSION = 'pg-v1'

export interface Prognosis {
  version: string
  general_appeal: number // probability 0-1
  final: number // unrounded blend, 0-1
  without_context: number // blend with Claude's no-context judgment, 0-1
  shape: { logit: number; points: number }
  context: { logit: number; points: number } | null
  inputs: {
    general_appeal: number // as Claude gave it, 0-100
    claude_with_context: number | null // 0-100
    claude_without_context: number | null // 0-100, null when not given
    mood: string | null
    mood_updated_at: string | null
    context_known: boolean
  }
  notes: string[]
}

const logit = (p: number) => Math.log(p / (1 - p))
const r4 = (x: number) => Math.round(x * 10000) / 10000

// The blend from a calc's stored parts and weights, optionally with Claude's
// judgment replaced. Same arithmetic as calculateHitProbability, unrounded.
export function blendFromCalc(c: ProbabilityCalc, claudeP?: number): number {
  const w = c.weights
  const total = w.claude + w.shape + w.listeners
  if (total <= 0) return clamp01(OVERALL_HIT_RATE)
  const cp = claudeP ?? c.components.claude?.p ?? 0
  return clamp01(
    (cp * w.claude + (c.components.shape?.p ?? 0) * w.shape + (c.components.listeners?.p ?? 0) * w.listeners) / total
  )
}

export function decomposePrognosis(c: ProbabilityCalc, input: {
  generalAppeal: unknown // 0-100
  claudeWithoutContext: unknown // 0-100
  mood: string | null
  moodUpdatedAt: string | null
}): Prognosis | null {
  const ga = Number(input.generalAppeal)
  if (input.generalAppeal == null || !Number.isFinite(ga)) return null
  const notes: string[] = []
  const G = clamp01(ga / 100)
  const final = blendFromCalc(c)

  const c0raw = Number(input.claudeWithoutContext)
  const c0 = input.claudeWithoutContext != null && Number.isFinite(c0raw) ? c0raw : null
  const mood = input.mood && input.mood.trim() ? input.mood.trim().slice(0, 200) : null
  const contextKnown = mood != null || c0 != null

  let withoutContext = final
  let context: Prognosis['context'] = null
  if (c0 != null && c.components.claude) {
    withoutContext = blendFromCalc(c, clamp01(c0 / 100))
    context = { logit: r4(logit(final) - logit(withoutContext)), points: r4((final - withoutContext) * 100) }
  } else if (c0 != null) {
    notes.push('no Claude judgment in the blend; context modifier not computed')
  } else if (contextKnown) {
    notes.push('mood known but no judgment without context given')
  }

  return {
    version: PROGNOSIS_VERSION,
    general_appeal: r4(G),
    final: r4(final),
    without_context: r4(withoutContext),
    shape: { logit: r4(logit(withoutContext) - logit(G)), points: r4((withoutContext - G) * 100) },
    context,
    inputs: {
      general_appeal: ga,
      claude_with_context: c.components.claude ? Math.round(c.components.claude.p * 1000) / 10 : null,
      claude_without_context: c0,
      mood,
      mood_updated_at: input.moodUpdatedAt ?? null,
      context_known: contextKnown,
    },
    notes,
  }
}
