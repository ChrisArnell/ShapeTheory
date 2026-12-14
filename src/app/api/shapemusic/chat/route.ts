import { NextResponse } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { CLAUDE_MODEL } from '@/lib/claude'

// Give Claude time to think and answer before Vercel stops the function.
export const maxDuration = 60

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
})

// Music dimensions - placeholder until user provides the real ones
// Hardcoded to avoid build-time Supabase client initialization issues
const MUSIC_DIMENSIONS = [
  'energy',
  'complexity',
  'lyrical_depth',
  'nostalgia',
  'rawness',
  'emotional_intensity',
  'groove',
  'experimentation',
  'authenticity',
  'atmosphere'
]

// Tool definitions for music
const tools: Anthropic.Messages.Tool[] = [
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
    description: "Creates a song suggestion in the UI. Call once per song you recommend.",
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
          description: "The PRIMARY probability (0-100). If user_initiated, this is the USER's stated probability. Otherwise it's your estimate."
        },
        ai_probability: {
          type: "number",
          description: "YOUR probability estimate (0-100). REQUIRED when user_initiated is true - we want to track both predictions. Not needed when you're the only one predicting."
        },
        reasoning: {
          type: "string",
          description: "Brief note about why this probability level"
        },
        user_initiated: {
          type: "boolean",
          description: "True if the USER provided their own probability, false if you (Abre) are making the prediction alone"
        }
      },
      required: ["title", "content_type", "hit_probability"]
    }
  }
]

export async function POST(request: Request) {
  try {
    const { messages, shape, shapebaseData, userHistory } = await request.json()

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
When you recommend songs, you MUST call create_prediction for EACH song in the SAME response.

Example - if recommending 3 songs, your response should contain:
- Your text message explaining the songs
- create_prediction tool call for song 1
- create_prediction tool call for song 2
- create_prediction tool call for song 3

All tool calls go in ONE response - do not wait, do not spread across turns.
The UI only shows songs with tool calls. No tool call = song doesn't appear.
Only call create_prediction for songs you recommend in THIS reply. Songs you recommended in earlier messages were already added (earlier tool calls aren't shown in the chat history), and the user may have locked them in or set them aside. Never re-add them or say you forgot to add them.

For user-initiated predictions (user says "I think X song will be 80%"):
- Set user_initiated: true
- Set hit_probability to their number
- Set ai_probability to YOUR estimate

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
- Format: "Song Title (Artist) - X% match"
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

    const response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 16000,
      system: systemPrompt,
      tools: tools,
      messages: filteredMessages
    })

    // Extract text and tool calls
    let textResponse = ''
    let shapeUpdates: { updates: Record<string, number>, reasoning: string } | null = null
    let nameUpdate: string | null = null
    let moodUpdate: string | null = null
    let newPredictions: {
      title: string
      artist?: string
      content_type: string
      hit_probability: number
      ai_probability?: number
      reasoning?: string
      user_initiated?: boolean
    }[] = []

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
        } else if (block.name === 'create_prediction') {
          newPredictions.push(block.input as {
            title: string
            artist?: string
            content_type: string
            hit_probability: number
            ai_probability?: number
            reasoning?: string
            user_initiated?: boolean
          })
        }
      }
    }

    // If Abre used tools but didn't provide text, continue the conversation
    if (!textResponse && (shapeUpdates || nameUpdate || moodUpdate || newPredictions.length > 0)) {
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
            const pred = block.input as { title: string; hit_probability: number }
            resultContent = `Prediction locked in! ${pred.title} added to their active list at ${pred.hit_probability}% probability.`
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
        { role: 'assistant' as const, content: response.content },
        { role: 'user' as const, content: toolResultMessages }
      ]

      const followUpResponse = await anthropic.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: 16000,
        system: systemPrompt,
        tools: tools,
        messages: followUpMessages
      })

      for (const block of followUpResponse.content) {
        if (block.type === 'text') {
          textResponse = block.text
        } else if (block.type === 'tool_use' && block.name === 'create_prediction') {
          // Capture any additional predictions from the follow-up response
          newPredictions.push(block.input as {
            title: string
            artist?: string
            content_type: string
            hit_probability: number
            ai_probability?: number
            reasoning?: string
            user_initiated?: boolean
          })
        }
      }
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
