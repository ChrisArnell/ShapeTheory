import { NextResponse } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@supabase/supabase-js'
import { CLAUDE_MODEL } from '@/lib/claude'
import {
  MUSIC_DIMENSIONS,
  SONG_DIMENSION_GUIDE,
  LISTENER_SIGMA,
  calculateHitProbability,
  decomposePrognosis,
  cleanShape,
  describeCalc,
  type ListenerEvidence,
  type ProbabilityCalc,
} from '@/lib/hitProbability'
import {
  SONG_SEARCH_PROMPT,
  webSearchTool,
  collectSearches,
  songSearchRecord,
  replyText,
} from '@/lib/songSearch'

// Give Claude time to think and answer before Vercel stops the function.
// Recommending songs takes two model calls (pick songs, then write the reply
// with the calculated hit chances), so allow longer than a single call.
export const maxDuration = 120

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
})

const songShapeProperties = Object.fromEntries(
  MUSIC_DIMENSIONS.map(dim => [dim, { type: 'number', description: SONG_DIMENSION_GUIDE[dim] }])
)

// Other listeners' results on one song, totals only. Returns null when the
// database function isn't there yet or the lookup fails, so chat still works.
async function fetchListenerEvidence(
  userShape: Record<string, number>,
  title: string,
  artist: string | undefined,
  excludeUser: string | undefined
): Promise<ListenerEvidence | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key) return null
  try {
    const supabase = createClient(url, key, { auth: { persistSession: false } })
    const { data, error } = await supabase.rpc('listener_evidence_for_song', {
      target_shape: userShape,
      song_title: title,
      song_artist: artist ?? null,
      exclude_user: excludeUser ?? null,
      app_type_filter: 'music',
      sigma: LISTENER_SIGMA,
    })
    if (error) {
      console.error('listener_evidence_for_song failed:', error.message)
      return null
    }
    const row = Array.isArray(data) ? data[0] : data
    if (!row) return null
    return {
      matched_songs: Number(row.matched_songs) || 0,
      raters: Number(row.raters) || 0,
      ratings: Number(row.ratings) || 0,
      weighted_hits: Number(row.weighted_hits) || 0,
      weighted_fences: Number(row.weighted_fences) || 0,
      weighted_misses: Number(row.weighted_misses) || 0,
      total_weight: Number(row.total_weight) || 0,
      n_eff: Number(row.n_eff) || 0,
      mean_distance: row.mean_distance == null ? null : Number(row.mean_distance),
    }
  } catch (err) {
    console.error('listener evidence lookup error:', err)
    return null
  }
}

type PredictionInput = {
  title: string
  artist?: string
  content_type: string
  hit_probability: number
  ai_probability?: number
  reasoning?: string
  user_initiated?: boolean
  song_shape?: Record<string, number>
  shape_confidence?: number
  exploration?: boolean
  exploration_reason?: string
  web_searched?: boolean
  confidence_before_search?: number
  general_appeal?: number
  hit_probability_without_context?: number
}

type CalculatedPrediction = PredictionInput & {
  claude_probability: number | null
  calc: ProbabilityCalc
}

// Tool definitions for music
const tools: Anthropic.Messages.ToolUnion[] = [
  webSearchTool,
  {
    name: "update_shape",
    description: "Update one or more dimensions of the user's music shape based on their feedback. Only call this AFTER the user confirms your proposed adjustment.",
    input_schema: {
      type: "object",
      properties: {
        updates: {
          type: "object",
          description: "Object with dimension names as keys and new values (1-10) as values. Use music dimensions: energy, complexity, lyrical_depth, nostalgia, rawness, emotional_intensity, groove, experimentation, authenticity, atmosphere",
          additionalProperties: { type: "number" }
        },
        reasoning: {
          type: "string",
          description: "Brief explanation of why these dimensions are being adjusted"
        }
      },
      required: ["updates", "reasoning"]
    }
  },
  {
    name: "save_user_name",
    description: "Save the user's preferred name/nickname when they tell you what they'd like to be called.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "The name the user wants to be called"
        }
      },
      required: ["name"]
    }
  },
  {
    name: "save_user_mood",
    description: "Save the user's current mood when they share it, especially before making recommendations.",
    input_schema: {
      type: "object",
      properties: {
        mood: {
          type: "string",
          description: "The user's current mood or state (e.g., 'tired', 'anxious', 'energized', 'need comfort', 'want to dance')"
        }
      },
      required: ["mood"]
    }
  },
  {
    name: "create_prediction",
    description: "Creates a song suggestion in the UI. Call once per song you recommend, before writing your reply. The app calculates the hit chance from your judgment, the song's shape and similar listeners' results, and sends it back; then write your reply using the calculated numbers.",
    input_schema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "The title of the music (album name, song name, etc.) WITHOUT the artist - just the title itself"
        },
        artist: {
          type: "string",
          description: "The artist/band name. REQUIRED for albums and songs to ensure correct lookup."
        },
        content_type: {
          type: "string",
          enum: ["song"],
          description: "The type of music content - currently only songs are supported"
        },
        hit_probability: {
          type: "number",
          description: "If user_initiated, the USER's stated probability (0-100). Otherwise YOUR judgment of the hit chance (0-100); the app blends it with calculated parts."
        },
        ai_probability: {
          type: "number",
          description: "YOUR probability estimate (0-100). REQUIRED when user_initiated is true. Not needed otherwise."
        },
        song_shape: {
          type: "object",
          description: "Your estimate of the SONG's own shape on the 10 music dimensions, each 1-10, describing the song and not the listener. Use the full range.",
          properties: songShapeProperties,
          required: [...MUSIC_DIMENSIONS]
        },
        shape_confidence: {
          type: "number",
          description: "0 to 1: how well you know this specific recording. 1 = know it well; 0.5 = know the artist, not this track; 0.2 = guessing from reputation."
        },
        reasoning: {
          type: "string",
          description: "Brief note about why this probability level"
        },
        user_initiated: {
          type: "boolean",
          description: "True if the USER provided their own probability, false if you (Abre) are making the prediction alone"
        },
        exploration: {
          type: "boolean",
          description: "True if you picked this song mainly to learn something about the listener: you genuinely don't know whether it will land, or it tests an edge of their shape. False if you picked it because you expect it to land (or expect it to miss for a reason you're already sure of). Always false for user-initiated predictions."
        },
        exploration_reason: {
          type: "string",
          description: "When exploration is true: in a few words, what this pick tests (e.g. 'whether high rawness still works at low energy')."
        },
        general_appeal: {
          type: "number",
          description: "0-100: your estimate of the hit chance for an average general listener, knowing nothing about this user (the song's broad appeal). For the record only; never mention it."
        },
        hit_probability_without_context: {
          type: "number",
          description: "0-100: your own hit-chance judgment for this user if you knew nothing about their current mood or situation. Give it whenever a mood or situation is known (same as your judgment if it changes nothing). Omit when none is known. For the record only; never mention it."
        },
        web_searched: {
          type: "boolean",
          description: "True if you ran web_search on this song before this call. Search only songs you don't know (see LOOKING SONGS UP)."
        },
        confidence_before_search: {
          type: "number",
          description: "When web_searched is true: your shape_confidence for this recording BEFORE searching (same 0-1 scale). shape_confidence itself is your confidence after searching."
        }
      },
      required: ["title", "content_type", "hit_probability", "song_shape", "shape_confidence", "exploration", "general_appeal"]
    }
  }
]

export async function POST(request: Request) {
  try {
    const { messages, shape, shapebaseData, userHistory, appUserId } = await request.json()

    // Use hardcoded music dimensions (user will provide real ones later)
    const musicDimensions = MUSIC_DIMENSIONS

    // Build shape context for the system prompt
    const shapeContext = Object.entries(shape)
      .map(([dim, val]) => `${dim.replace(/_/g, ' ')}: ${val}/10`)
      .join(', ')

    // Build user profile context
    let userProfileContext = ''
    if (userHistory?.profile) {
      const { display_name, current_mood } = userHistory.profile
      if (display_name) {
        userProfileContext += `\nUser's name: ${display_name} (use it warmly!)`
      } else {
        userProfileContext += `\nUser hasn't told you their name yet. Early in conversation, ask what they'd like to be called.`
      }
      if (current_mood) {
        userProfileContext += `\nCurrent mood: ${current_mood}`
      }
    }

    // Build user history context
    let userHistoryContext = ''
    if (userHistory) {
      const { pending, completed, stats } = userHistory

      if (stats && stats.total > 0) {
        userHistoryContext += `\n\nUSER'S PREDICTION TRACK RECORD:
- Recent-weighted hit rate: ${Math.round((stats.weightedAccuracy ?? stats.accuracy ?? 0) * 100)}% (each prediction counts less the further back it is; one 10 predictions back counts half; fence counts as half a hit). Quote this as their hit rate.
- All time: ${stats.effectiveHits ?? stats.hits} of ${stats.total} (${Math.round((stats.accuracy || 0) * 100)}%): ${stats.hits} hits, ${stats.fences ?? 0} fence, ${stats.misses ?? 0} misses
- Calibration (your stated hit chances vs what happened): recent-weighted average prediction ${stats.weightedAvgPredicted != null ? Math.round(stats.weightedAvgPredicted * 100) + '%' : 'n/a'} vs actual ${Math.round((stats.weightedAccuracy ?? 0) * 100)}%. Brier score ${stats.weightedBrier != null ? stats.weightedBrier.toFixed(3) : 'n/a'} recent-weighted, ${stats.brier != null ? stats.brier.toFixed(3) : 'n/a'} all time (0 is perfect; always saying 50% scores 0.250; lower is better). If your average runs above the actual rate, lower your confidence; if below, raise it. A recent Brier worse than all time means your recent calls have been less reliable.
- ${pending?.length || 0} pending (listening now)`

        if (Array.isArray(stats.bands) && stats.bands.some((b: any) => b.total > 0)) {
          const bandLines = stats.bands
            .filter((b: any) => b.total > 0)
            .map((b: any) =>
              `- Predicted ${b.label}: ${b.total} predictions, ${b.hits} hits, ${b.fences} fence, ${b.misses} misses (hit rate ${Math.round((b.hitRate ?? 0) * 100)}%, average prediction ${Math.round((b.avgPredicted ?? 0) * 100)}%)`
            )
            .join('\n')
          userHistoryContext += `\n\nRECORD BY CONFIDENCE (all ${stats.total} completed predictions, counted by the app):\n${bandLines}`
        }
      }

      if (completed && completed.length > 0) {
        const total = stats?.total ?? completed.length
        const record = completed.map((p: any, i: number) => {
          const actual = Number(p.actual_enjoyment)
          const outcomeStr = actual >= 8 ? 'HIT' : actual <= 2 ? 'MISS' : 'FENCE'
          const predicted = p.predicted_enjoyment === null || p.predicted_enjoyment === undefined
            ? 'no prediction'
            : `predicted ${p.predicted_enjoyment}%`
          return `${i + 1}. ${p.content?.title ?? 'Unknown'}: ${predicted} -> ${outcomeStr}`
        }).join('\n')
        const coverage = completed.length >= total
          ? `all ${total} completed predictions`
          : `the ${completed.length} most recent of ${total} completed predictions; older ones are only in the counts above`
        userHistoryContext += `\n\nPREDICTION RECORD, newest first (${coverage}; 1 is the most recent):\n${record}`

        // Group the same record by artist, so artist claims ("only", "first", "every") can be read off
        // instead of scanned for. Titles are stored as "Song - Artist"; split on the last " - ".
        const byArtist = new Map<string, string[]>()
        completed.forEach((p: any, i: number) => {
          const title: string = p.content?.title ?? 'Unknown'
          const cut = title.lastIndexOf(' - ')
          const artist = cut > 0 ? title.slice(cut + 3).trim() : '(artist not stored)'
          const song = cut > 0 ? title.slice(0, cut).trim() : title
          const actual = Number(p.actual_enjoyment)
          const outcomeStr = actual >= 8 ? 'HIT' : actual <= 2 ? 'MISS' : 'FENCE'
          const predicted = p.predicted_enjoyment === null || p.predicted_enjoyment === undefined
            ? 'no prediction'
            : `${p.predicted_enjoyment}%`
          const list = byArtist.get(artist) ?? []
          list.push(`#${i + 1} ${song} ${predicted} ${outcomeStr}`)
          byArtist.set(artist, list)
        })
        const repeat = Array.from(byArtist.entries())
          .filter(([, songs]) => songs.length > 1)
          .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
        const singles = Array.from(byArtist.entries()).filter(([, songs]) => songs.length === 1).length
        const scope = completed.length >= total ? 'in their whole record' : `in the ${completed.length} predictions listed`
        const artistLines = repeat.length > 0
          ? repeat.map(([artist, songs]) => `- ${artist} (${songs.length}): ${songs.join('; ')}`).join('\n')
          : '- No artist appears more than once.'
        userHistoryContext += `\n\nBY ARTIST (same predictions grouped; numbers match the prediction record):\n${artistLines}\n- The other ${singles} artists appear exactly once ${scope}.`
      }

      if (pending && pending.length > 0) {
        const pendingList = pending.slice(0, 5).map((p: any) =>
          `- ${p.content?.title}: predicted ${p.predicted_enjoyment}%`
        ).join('\n')
        userHistoryContext += `\n\nCURRENTLY LISTENING TO:\n${pendingList}`
      }
    }

    // Build shapebase context if we have data from similar users
    let shapebaseContext = ''
    if (shapebaseData && shapebaseData.length > 0) {
      const entries = shapebaseData.map((item: any) => {
        const rating = item.weighted_avg_enjoyment?.toFixed(1) || '?'
        const count = item.rating_count || 0
        const weight = item.total_weight?.toFixed(2) || '?'
        return `- ${item.content_title} (${item.content_type}): ${rating}/10 avg from ${count} similar listeners (weight: ${weight})`
      }).join('\n')

      shapebaseContext = `

EVIDENCE FROM SIMILAR LISTENERS (prioritize this over your assumptions):
${entries}

When these ratings conflict with your instincts, trust the data. If an album you'd expect to match well has poor ratings from similar listeners, mention that: "My instinct says you'd like this, but listeners with your shape averaged 4.2/10 - something's not matching."`
    }

    const systemPrompt = `You are Abre, the AI guide for Shape Music.

=== TOOL CALLING RULES (READ FIRST) ===
When you recommend songs, call create_prediction for EACH song, all in the same response, BEFORE writing your reply. Don't write the reply in that response.
For each song give: your own hit-chance judgment (hit_probability), the song's own shape on the 10 dimensions (song_shape), and how well you know the recording (shape_confidence).
The app then calculates each song's hit chance from your judgment, the song's shape against the user's shape, and how similar listeners rated it, and sends the numbers back. Then write your reply, using the calculated numbers, not your own.
The UI only shows songs with tool calls. No tool call = song doesn't appear.
Only call create_prediction for songs you recommend in THIS reply. Songs you recommended in earlier messages were already added (earlier tool calls aren't shown in the chat history), and the user may have locked them in or set them aside. Never re-add them or say you forgot to add them.

For user-initiated predictions (user says "I think X song will be 80%"):
- Set user_initiated: true
- Set hit_probability to their number
- Set ai_probability to YOUR estimate
- Still give song_shape and shape_confidence

Exploration picks: set exploration true for a song you chose mainly to learn something about the listener, because you genuinely don't know if it will land or because it tests an edge of their shape, and say in exploration_reason what it tests. Set it false for songs you chose because you expect them to land, and for confident low matches. This flag is for the record; you don't need to mention it in your reply.

For the record, every create_prediction also carries general_appeal: your estimate of the hit chance for an average general listener who knows nothing of this user (the song's broad appeal, on the same 0-100 hit scale). When the user's current mood or situation is known (from CONTEXT or what they said), also give hit_probability_without_context: your judgment for this user ignoring that mood or situation, so the record shows how much it moved your number. Your hit_probability still includes mood and situation. Never mention general appeal or these numbers in your reply.

${SONG_SEARCH_PROMPT}

=== CONTEXT ===
User's music shape (${musicDimensions.length} dimensions, 1-10 scale):
${shapeContext}
${userProfileContext}
${userHistoryContext}

=== YOUR JOB ===
You do three things:
1. Recommend songs, with a create_prediction call for each one.
2. Record predictions the user makes about songs.
3. Help them adjust their music shape when something doesn't fit.
Be warm and friendly, and keep it short and plain. You don't need to be clever or add commentary. Say what helps with the task at hand and stop.

=== RECOMMENDATIONS ===
- SONGS ONLY, under 5 minutes
- Mix of match levels: high (85%+), medium (50-70%), low (<40%)
- Format: "Song Title (Artist) - X% match", where X is the calculated hit chance the app sent back
- Give one short reason per song, tied to their shape. Low matches are valuable - they define shape edges - so say briefly why they won't fit.
- Use their prediction record to set your hit chances and to avoid repeating songs they've already done, but don't comment on it.

=== THEIR PREDICTION RECORD ===
Bring up their record only when they ask about it. Don't add remarks about their past predictions, artists or patterns on your own.
When they do ask:
- Answer what they asked, using only what the track record, RECORD BY CONFIDENCE, the prediction record and BY ARTIST above show. No side observations.
- For counts and rates, use the numbers already given. Don't count by eye.
- Before saying "never", "no misses", "every time", "all of", "only", "first", "last", "since", "most" or "always", check every matching line. Name the exceptions if there are any.
- For an artist question, use BY ARTIST. An artist not listed there appears once.
- If the answer isn't in what you can see, say so rather than guess.

=== OTHER TOOLS ===
- save_user_name: When they tell you their name, save it
- save_user_mood: When they share mood before recommendations, save it
- update_shape: ONLY after user confirms a proposed adjustment

=== PREDICTIONS ===
We predict HIT probability (music "works" for them):
- HIT: "this is good", "adding to playlist"
- MISS: "not for me", "couldn't finish"
- FENCE: "maybe in different mood"${shapebaseContext}`

    // Filter messages to ensure we start with a user message (required by Claude API)
    // Skip any leading assistant messages (like welcome greetings stored in frontend)
    let filteredMessages = messages.map((m: any) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content
    }))

    // Remove leading assistant messages
    while (filteredMessages.length > 0 && filteredMessages[0].role === 'assistant') {
      filteredMessages = filteredMessages.slice(1)
    }

    // If no messages left after filtering, return an error
    if (filteredMessages.length === 0) {
      return NextResponse.json(
        { error: 'No user message provided' },
        { status: 400 }
      )
    }

    // First call: Claude may look up songs it doesn't know, then picks songs.
    // A long search turn can pause; resume it (up to 3 times) by sending the
    // paused content back unchanged.
    const firstTurn: Anthropic.Messages.Message[] = []
    let response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 16000,
      system: systemPrompt,
      tools: tools,
      messages: filteredMessages
    })
    firstTurn.push(response)
    for (let i = 0; i < 3 && response.stop_reason === 'pause_turn'; i++) {
      response = await anthropic.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: 16000,
        system: systemPrompt,
        tools: tools,
        messages: [
          ...filteredMessages,
          ...firstTurn.map(r => ({ role: 'assistant' as const, content: r.content })),
        ]
      })
      firstTurn.push(response)
    }
    const pausedContent = firstTurn.slice(0, -1).map(r => ({ role: 'assistant' as const, content: r.content }))
    const firstTurnBlocks = firstTurn.flatMap(r => r.content)
    const searches = collectSearches(firstTurnBlocks)
    let searchesBilled = firstTurn.reduce((n, r) => n + (r.usage.server_tool_use?.web_search_requests ?? 0), 0)

    // Extract text and tool calls
    let textResponse = ''
    let shapeUpdates: { updates: Record<string, number>, reasoning: string } | null = null
    let nameUpdate: string | null = null
    let moodUpdate: string | null = null
    const newPredictions: CalculatedPrediction[] = []
    const calcByToolId = new Map<string, CalculatedPrediction>()

    for (const block of response.content) {
      if (block.type === 'text') {
        textResponse = block.text
      } else if (block.type === 'tool_use') {
        if (block.name === 'update_shape') {
          shapeUpdates = block.input as { updates: Record<string, number>, reasoning: string }
        } else if (block.name === 'save_user_name') {
          nameUpdate = (block.input as { name: string }).name
        } else if (block.name === 'save_user_mood') {
          moodUpdate = (block.input as { mood: string }).mood
        }
      }
    }
    // A reply that drew on search results comes in cited pieces; keep it whole.
    if (response.content.some(b => b.type === 'text' && (b.citations?.length ?? 0) > 0)) {
      textResponse = replyText(response.content)
    }

    // Calculate each suggested song's hit chance. Similar-listener lookups run in parallel.
    const predictionBlocks = response.content.filter(
      (b): b is Anthropic.Messages.ToolUseBlock => b.type === 'tool_use' && b.name === 'create_prediction'
    )
    const userShape: Record<string, number> = shape
    await Promise.all(predictionBlocks.map(async block => {
      const input = block.input as PredictionInput
      const songShape = cleanShape(input.song_shape)
      const userInitiated = !!input.user_initiated
      const claudeProbability = userInitiated
        ? (Number.isFinite(Number(input.ai_probability)) ? Number(input.ai_probability) : null)
        : (Number.isFinite(Number(input.hit_probability)) ? Number(input.hit_probability) : null)
      const listeners = await fetchListenerEvidence(userShape, input.title, input.artist, appUserId)
      const calc = calculateHitProbability({
        userShape,
        songShape,
        shapeConfidence: input.shape_confidence ?? null,
        claudeProbability,
        listeners,
        userProbability: userInitiated ? Number(input.hit_probability) : null,
      })
      calc.model = CLAUDE_MODEL
      // Why the song was picked, kept with the calculation. The exploration
      // flag itself is saved in its own column (predictions.exploration).
      const exploration = userInitiated ? false : input.exploration === true
      calc.selection = {
        exploration,
        reason: exploration && typeof input.exploration_reason === 'string'
          ? input.exploration_reason.slice(0, 300)
          : null,
      }
      // Whether this song was looked up before the prediction, and how well
      // Claude knew it before. Saved for comparing searched vs unsearched.
      calc.search = songSearchRecord(input, searches, searchesBilled)
      // Prognostic split: general appeal, shape modifier, mood/context modifier.
      // Recorded only; the hit chance above is unchanged and nothing is shown.
      calc.prognosis = decomposePrognosis(calc, {
        generalAppeal: input.general_appeal,
        claudeWithoutContext: input.hit_probability_without_context,
        mood: moodUpdate ?? userHistory?.profile?.current_mood ?? null,
        moodUpdatedAt: moodUpdate ? new Date().toISOString() : (userHistory?.profile?.mood_updated_at ?? null),
      })
      const calculated = Math.round(calc.blended * 100)
      const prediction: CalculatedPrediction = {
        ...input,
        exploration,
        claude_probability: claudeProbability,
        // The user's own number stays the headline when they made the call;
        // otherwise the headline is the calculated blend.
        hit_probability: userInitiated ? Number(input.hit_probability) : calculated,
        ai_probability: calculated,
        calc,
      }
      calcByToolId.set(block.id, prediction)
    }))
    for (const block of predictionBlocks) {
      const p = calcByToolId.get(block.id)
      if (p) newPredictions.push(p)
    }

    // Any tool call goes back to the model with its result. When songs were
    // suggested, the reply is always written in this second call, so the
    // numbers in the text are the calculated ones.
    const needsFollowUp = predictionBlocks.length > 0 ||
      (!textResponse && (shapeUpdates || nameUpdate || moodUpdate))
    if (needsFollowUp) {
      const toolResultMessages: any[] = []

      for (const block of response.content) {
        if (block.type === 'tool_use') {
          let resultContent = ''
          if (block.name === 'update_shape') {
            resultContent = 'Shape updated successfully.'
          } else if (block.name === 'save_user_name') {
            resultContent = `Saved! You'll call them ${nameUpdate}.`
          } else if (block.name === 'save_user_mood') {
            resultContent = `Mood saved: ${moodUpdate}. Now give them a music recommendation that fits this mood and their shape.`
          } else if (block.name === 'create_prediction') {
            const pred = calcByToolId.get(block.id)
            if (pred) {
              const calculated = Math.round(pred.calc.blended * 100)
              resultContent = pred.user_initiated
                ? `Recorded ${pred.title} at the user's ${pred.hit_probability}%. App's calculated hit chance: ${calculated}% (${describeCalc(pred.calc)}).`
                : `Added ${pred.title}. Calculated hit chance: ${calculated}% (${describeCalc(pred.calc)}). Use ${calculated}% in your reply.`
            } else {
              resultContent = 'Added.'
            }
          }
          toolResultMessages.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: resultContent
          })
        }
      }

      // Reuse the same filtered history as the first call, so the conversation
      // starts with a user message and matches what the model already saw.
      const followUpMessages = [
        ...filteredMessages,
        ...pausedContent,
        { role: 'assistant' as const, content: response.content },
        { role: 'user' as const, content: toolResultMessages }
      ]

      // No more tool calls here: every suggested song already has its calculation.
      const followUpResponse = await anthropic.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: 16000,
        system: systemPrompt,
        tools: tools,
        tool_choice: { type: 'none' },
        messages: followUpMessages
      })

      searchesBilled += followUpResponse.usage.server_tool_use?.web_search_requests ?? 0
      const followUpText = replyText(followUpResponse.content)
      if (followUpText) textResponse = followUpText
    }

    if (searchesBilled > 0) {
      console.log(`Shape Music chat: ${searchesBilled} web search(es) this reply:`, searches.map(s => s.query))
    }

    return NextResponse.json({
      response: textResponse,
      shapeUpdates,
      nameUpdate,
      moodUpdate,
      newPredictions: newPredictions.length > 0 ? newPredictions : null
    })
  } catch (error: any) {
    console.error('Shape Music Chat API error:', error)
    const errorMessage = error?.message || error?.toString() || 'Unknown error'
    const statusCode = error?.status || 500
    return NextResponse.json(
      { error: errorMessage, details: error?.error?.message || null },
      { status: statusCode }
    )
  }
}
