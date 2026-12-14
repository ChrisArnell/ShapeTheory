import { NextResponse } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { CLAUDE_MODEL } from '@/lib/claude'

// Writes the summary layer of a listener assessment: Claude's short, plain
// account of why a song hit, missed or sat on the fence for this listener,
// from the listener's note and the conversation about the song after the
// rating. Also says whether the conversation has moved off the song, so the
// app stops adding later messages to this song's record.
// Nothing is saved here; the browser saves the result under the listener's
// own session, like every other prediction write.

const SUMMARY_VERSION = 'as-v1'
export const maxDuration = 60

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
})

const MAX_TURNS = 20
const MAX_CHARS = 4000

type Turn = { role: string; content: string }

const tool: Anthropic.Messages.Tool = {
  name: 'record_assessment',
  description: 'Record the summary of why this song hit, missed or sat on the fence for this listener.',
  input_schema: {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        description: "One to three plain sentences on why it landed, didn't, or was mixed, based only on what the listener said. Keep the listener's own words for specific things (an instrument, the vocals, the tempo, a mood). If the listener gave no reason, write exactly: No reason given.",
      },
      moved_on: {
        type: 'boolean',
        description: 'True if the latest listener message is no longer about this song (for example, asking for new recommendations or talking about something else).',
      },
    },
    required: ['summary', 'moved_on'],
  },
}

const speaker = (role: string) =>
  role === 'user' ? 'LISTENER' : role === 'assistant' ? 'ABRE (the app\'s guide)' : 'APP'

export async function POST(request: Request) {
  try {
    const body = await request.json()
    const title = String(body.title ?? '').slice(0, 300)
    const outcome = String(body.outcome ?? '')
    const predicted = Number(body.predicted)
    const note = typeof body.note === 'string' ? body.note.slice(0, MAX_CHARS) : ''
    const conversation: Turn[] = Array.isArray(body.conversation)
      ? body.conversation.slice(0, MAX_TURNS).map((t: any) => ({
          role: String(t?.role ?? ''),
          content: String(t?.content ?? '').slice(0, MAX_CHARS),
        }))
      : []

    if (!title || !['hit', 'fence', 'miss'].includes(outcome)) {
      return NextResponse.json({ error: 'title and outcome are required' }, { status: 400 })
    }

    const transcript = conversation
      .map(t => `${speaker(t.role)}: ${t.content}`)
      .join('\n\n')

    const prompt = `A listener rated a song that Shape Music predicted for them.

Song: ${title}
Predicted chance they'd like it: ${Number.isFinite(predicted) ? `${predicted}%` : 'unknown'}
Their rating: ${outcome.toUpperCase()} (hit = liked it, fence = mixed, miss = didn't)
Their note when rating: ${note ? `"${note}"` : '(none)'}

Conversation about the song after the rating:
${transcript || '(none)'}

Summarize why this song ${outcome === 'hit' ? 'landed' : outcome === 'miss' ? "didn't land" : 'was mixed'} for this listener.
- Use only what the LISTENER said (their note and their messages). Abre's and the app's words are context, not evidence.
- Don't guess at reasons they didn't give, and don't use the app's dimension names unless the listener did.
- Ignore listener messages that aren't about this song.
Reply only by calling record_assessment, once.`

    const response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 1000,
      tools: [tool],
      // Opus 5.5 doesn't accept a forced tool_choice, so the prompt asks for the call.
      tool_choice: { type: 'auto' },
      messages: [{ role: 'user', content: prompt }],
    })

    const block = response.content.find(
      (b): b is Anthropic.Messages.ToolUseBlock => b.type === 'tool_use' && b.name === 'record_assessment'
    )
    if (!block) {
      return NextResponse.json({ error: 'No summary returned' }, { status: 502 })
    }
    const input = block.input as { summary?: string; moved_on?: boolean }

    return NextResponse.json({
      summary: String(input.summary ?? '').trim() || 'No reason given.',
      moved_on: input.moved_on === true,
      version: SUMMARY_VERSION,
      model: CLAUDE_MODEL,
    })
  } catch (error: any) {
    console.error('Assessment summary error:', error)
    return NextResponse.json(
      { error: error?.message || 'Unknown error' },
      { status: error?.status || 500 }
    )
  }
}
