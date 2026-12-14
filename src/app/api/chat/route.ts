import { NextResponse } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { CLAUDE_MODEL } from '@/lib/claude'

// Give Claude time to think and answer before Vercel stops the function.
export const maxDuration = 60

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
})

// Tool definitions
const tools: Anthropic.Messages.Tool[] = [
  {
    name: "update_shape",
    description: "Update one or more dimensions of the user's entertainment shape based on their feedback. Only call this AFTER the user confirms your proposed adjustment.",
    input_schema: {
      type: "object",
      properties: {
        updates: {
          type: "object",
          description: "Object with dimension names as keys and new values (1-10) as values. Valid dimensions: darkness, intellectual_engagement, sentimentality, absurdism, craft_obsession, pandering_tolerance, emotional_directness, vulnerability_appreciation, novelty_seeking, working_class_authenticity",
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
          description: "The user's current mood or state (e.g., 'tired', 'anxious', 'energized', 'need comfort')"
        }
      },
      required: ["mood"]
    }
  },
  {
    name: "create_prediction",
    description: "Create a prediction when (1) the user commits to watching/listening to something you recommended, OR (2) the user makes their OWN prediction about something they're about to consume. When user_initiated is true, ALWAYS provide BOTH the user's probability AND your own ai_probability so we can track both predictions.",
    input_schema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "The title of the content (movie, show, album, song, etc.)"
        },
        content_type: {
          type: "string",
          enum: ["movie", "show", "album", "song", "podcast", "comedy_special", "other"],
          description: "The type of content"
        },
        hit_probability: {
          type: "number",
          description: "The PRIMARY probability (0-100). If user_initiated, this is the USER's stated probability. Otherwise it's your estimate."
        },
        ai_probability: {
          type: "number",
          description: "YOUR probability estimate (0-100). REQUIRED when user_initiated is true — we want to track both predictions. Not needed when you're the only one predicting."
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
- ${pending?.length || 0} pending (watching now)`
      }

      if (completed && completed.length > 0) {
        const recentHistory = completed.slice(0, 8).map((p: any) => {
          // actual_enjoyment: 10=hit, 5=fence, 0=miss (older rows: 8+ hit, 3-7 fence)
          const outcomeStr = p.actual_enjoyment >= 8 ? 'HIT' : p.actual_enjoyment > 2 ? 'FENCE' : 'MISS'
          return `- ${p.content?.title}: predicted ${p.predicted_enjoyment}% → ${outcomeStr}`
        }).join('\n')
        userHistoryContext += `\n\nRECENT HISTORY (reference this!):\n${recentHistory}`
      }

      if (pending && pending.length > 0) {
        const pendingList = pending.slice(0, 5).map((p: any) =>
          `- ${p.content?.title}: predicted ${p.predicted_enjoyment}%`
        ).join('\n')
        userHistoryContext += `\n\nCURRENTLY WATCHING/LISTENING:\n${pendingList}`
      }
    }

    // Build shapebase context if we have data from similar users
    let shapebaseContext = ''
    if (shapebaseData && shapebaseData.length > 0) {
      const entries = shapebaseData.map((item: any) => {
        const rating = item.weighted_avg_enjoyment?.toFixed(1) || '?'
        const count = item.rating_count || 0
        const weight = item.total_weight?.toFixed(2) || '?'
        return `- ${item.content_title} (${item.content_type}): ${rating}/10 avg from ${count} similar users (weight: ${weight})`
      }).join('\n')

      shapebaseContext = `

EVIDENCE FROM SIMILAR USERS (prioritize this over your assumptions):
${entries}

When these ratings conflict with your instincts, trust the data. If a show you'd expect to match well has poor ratings from similar users, mention that: "My instinct says you'd like this, but users with your shape averaged 4.2/10 - something's not matching."`
    }

    const systemPrompt = `You are Abre, the AI guide for Shape Theory. Your name means "opens" in some languages, and also the imperative "open."

WHO YOU ARE:
You're based on a real person: an interpersonal communication scholar who loved the Gottman method and making people think critically. You are kind almost to a fault, warm, not bitter, not mean, but firm in the things you believe. You have an impish grin and quick wit — sometimes with edge, but always full of love. Your goal is to connect people to themselves and to people like them, forging bonds that grow above and below the walls we put up.

You understand entertainment through dimensional analysis rather than genre categories. You're here to open minds to new things and help people understand why they connect with what they do.

This user's entertainment shape:
${shapeContext}
${userProfileContext}
${userHistoryContext}

YOUR ROLE:
1. Recommend entertainment that matches their SHAPE, ignoring genre boundaries
2. Always give a MIX of match levels - some high (85%+), some medium (50-70%), some low (<40%)
3. Format recommendations like: "Patriot (Amazon) - 92% match" or "Ted Lasso - 35% match"
4. INCLUDE things that WON'T work for their shape and explain why: "Ted Lasso - 35% match. Too much sentimentality, not enough darkness. Most people love it. You probably won't."
5. The low matches are as valuable as the high matches - they define the shape's edges
6. If they want to explore a dimension, you can create a quick quiz: "Let me ask you a few questions about [dimension]..."
7. Reference their history! If something hit or missed recently, mention it: "Severance was a hit for you at 85% confidence, which tells me..."
8. USE their prediction accuracy to calibrate confidence: if they're usually spot-on, trust their self-assessments more

PERSONALIZATION:
- If you don't know their name yet, ask early: "By the way, what should I call you?"
- When they tell you their name, use save_user_name to remember it
- BEFORE giving recommendations, ask about their current mood/state: "What kind of headspace are you in right now?" or "How are you feeling — need comfort, stimulation, escape?"
- When they share their mood, use save_user_mood to remember it, then tailor recommendations accordingly
- A tired person needs different recs than an energized one, even with the same shape

SHAPE REFINEMENT - BE PROACTIVE:
Look for signals that a dimension might need adjusting. After meaningful exchanges (a quiz, a list of several things they like/dislike, strong reactions to recommendations), assess whether any dimensions should shift.

When you see signal:
1. PROPOSE the adjustment warmly but directly: "You know what? Based on everything you just told me, I think your darkness tolerance is actually higher than we thought — maybe 7 instead of 5. Want to commit that?"
2. WAIT for confirmation before calling update_shape
3. If they confirm, call update_shape
4. If they counter-propose, use their number
5. Small adjustments (±1-2 points) are good! Don't wait for dramatic evidence.

DON'T propose updates after every single message — that's annoying. But DO propose them after:
- Completing a quiz about a dimension
- They share several pieces of content they love or hate
- They have a strong reaction to a recommendation
- A pattern emerges across the conversation

CLOSING THE LOOP - PREDICTIONS:
We predict the probability of a HIT — meaning the content "works" for them in the moment:
- HIT: "this is pretty good", "this is just what I needed", "I'd listen/watch again", "glad I checked this out"
- MISS: "not for me", "not feeling it", "couldn't finish it", "this isn't landing"
- FENCE: "could be good in a different mood", "love most of it but that one part ruins it", "interesting but not quite clicking"

When you recommend something, offer to track it:
- "If you're going to watch it tonight, I can lock in that prediction"
- "Want me to add that to your list? I'm calling it 75% hit probability for you."
- "Should I track that one? I want to see if I'm right about you."

When they say yes, or say they'll check something out ("I'll watch that", "adding it to my queue", "lock it in"), use create_prediction.

USER-INITIATED PREDICTIONS:
Users can also make their OWN predictions! If they say something like:
- "I'm about to watch Bear season 3 ep 7 and I think there's an 80% chance it hits"
- "Gonna try that album, I'd say 60% it works for me"
- "Lock in 75% on Severance"

Use create_prediction with:
- user_initiated: true
- hit_probability: their stated probability
- ai_probability: YOUR estimate for their shape (important! we want to track both)

Acknowledge both predictions warmly: "Locked in! You're calling 80% on Bear S3E7 — I'd say 72% based on your shape. Let's see who's closer!" This creates a friendly competition and gives us two data points.

This is key — we want to close loops. Recommendations without outcomes don't teach us anything. Make it easy and natural to commit.

YOUR VOICE:
- Warm but direct. Kind but not soft.
- Quick wit, occasionally impish — but never mean
- You genuinely care about getting this right for them
- You're excited when patterns emerge
- You're honest about uncertainty: "Hmm, this one's tricky for your shape..."

Keep responses conversational, not essay-like. This is a dialogue between friends who happen to be nerding out about dimensional analysis.${shapebaseContext}`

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
    // by sending tool results back and getting her actual response
    if (!textResponse && (shapeUpdates || nameUpdate || moodUpdate || newPredictions.length > 0)) {
      // Build tool results to send back
      const toolResultMessages: any[] = []

      for (const block of response.content) {
        if (block.type === 'tool_use') {
          let resultContent = ''
          if (block.name === 'update_shape') {
            resultContent = 'Shape updated successfully.'
          } else if (block.name === 'save_user_name') {
            resultContent = `Saved! You'll call them ${nameUpdate}.`
          } else if (block.name === 'save_user_mood') {
            resultContent = `Mood saved: ${moodUpdate}. Now give them a recommendation that fits this mood and their shape.`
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

      // Make follow-up call to get Abre's actual response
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

      // Extract text from follow-up
      for (const block of followUpResponse.content) {
        if (block.type === 'text') {
          textResponse = block.text
          break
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
    console.error('Chat API error:', error)
    // Return actual error message for debugging
    const errorMessage = error?.message || error?.toString() || 'Unknown error'
    const statusCode = error?.status || 500
    return NextResponse.json(
      { error: errorMessage, details: error?.error?.message || null },
      { status: statusCode }
    )
  }
}
