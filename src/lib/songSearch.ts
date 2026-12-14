// Web search for Shape Music songs Claude doesn't know.
//
// Abre may look a song up only when it isn't in Claude's training data
// (released after it, or she doesn't recognize it) or when her knowledge of
// that recording is low. "Low" is a set line, not a fitted one: a
// shape_confidence of LOW_KNOWLEDGE_MAX or below before searching, which on
// Abre's scale means she knows the artist at most, not the track.
// What each search did is saved with the prediction (probability_calc.search),
// so searched and unsearched predictions can be scored against each other.

import type Anthropic from '@anthropic-ai/sdk'

export const SONG_SEARCH_VERSION = 'ws-v1'

// Search only when knowledge of the recording is at or below this, on the
// shape_confidence scale (1 know it well, 0.5 know the artist not the track,
// 0.2 guessing from reputation).
export const LOW_KNOWLEDGE_MAX = 0.5

// Most searches in one reply. Each search costs $0.01 plus the tokens of
// its results.
export const SONG_SEARCH_MAX_USES = 3

// Basic web search: results go straight to Claude, with no code-execution
// filtering step, so the two-call chat flow needs no container handling.
export const webSearchTool: Anthropic.Messages.WebSearchTool20250305 = {
  type: 'web_search_20250305',
  name: 'web_search',
  max_uses: SONG_SEARCH_MAX_USES,
}

export const SONG_SEARCH_PROMPT = `=== LOOKING SONGS UP ===
You have web_search for one purpose only: learning what a specific song sounds like before you give its shape and hit chance.
Search a song only when:
- it isn't in your training data (released after what you know, or you don't recognize it), or
- your knowledge of this recording is low: before searching you'd put shape_confidence at ${LOW_KNOWLEDGE_MAX} or below.
Never search songs you know well, and never search for anything else.
Search first and read the results, then call create_prediction for that song with web_searched true and confidence_before_search set to your confidence before you searched. Look for how it sounds: reviews, genre tags, instruments, tempo, mood. One search per song is usually enough; at most ${SONG_SEARCH_MAX_USES} per reply. If the results don't tell you how it sounds, keep shape_confidence low.`

export interface SearchQuery {
  query: string
  // A result came back before the predictions were made.
  completed: boolean
  error: string | null
}

export interface SongSearchRecord {
  version: string
  used: boolean
  confidence_before: number | null
  queries: SearchQuery[]
  // Searches billed for the whole reply (all songs).
  reply_searches: number
  low_knowledge_max: number
}

// Every web search Claude ran in these responses, in order.
export function collectSearches(contents: Anthropic.Messages.ContentBlock[]): SearchQuery[] {
  const results = new Map<string, string | null>()
  for (const block of contents) {
    if (block.type === 'web_search_tool_result') {
      const c = block.content as any
      results.set(block.tool_use_id, Array.isArray(c) ? null : (c?.error_code ?? 'error'))
    }
  }
  const out: SearchQuery[] = []
  for (const block of contents) {
    if (block.type === 'server_tool_use' && block.name === 'web_search') {
      const query = String((block.input as any)?.query ?? '')
      out.push({
        query,
        completed: results.has(block.id),
        error: results.get(block.id) ?? null,
      })
    }
  }
  return out
}

// The search record for one prediction. A song counts as searched when Abre
// says so, or when a query names its title or artist.
export function songSearchRecord(
  input: { title: string; artist?: string; web_searched?: boolean; confidence_before_search?: number },
  searches: SearchQuery[],
  replySearches: number
): SongSearchRecord {
  const title = input.title?.toLowerCase().trim()
  const artist = input.artist?.toLowerCase().trim()
  const queries = searches.filter(s => {
    const q = s.query.toLowerCase()
    return (!!title && q.includes(title)) || (!!artist && q.includes(artist))
  })
  const before = Number(input.confidence_before_search)
  const used = input.web_searched === true || queries.length > 0
  return {
    version: SONG_SEARCH_VERSION,
    used,
    confidence_before: used && Number.isFinite(before) ? Math.min(1, Math.max(0, before)) : null,
    queries,
    reply_searches: replySearches,
    low_knowledge_max: LOW_KNOWLEDGE_MAX,
  }
}

// Short source list for a reply that drew on search results, so the listener
// can see where the description came from. The chat shows plain text.
export function sourcesLine(blocks: Anthropic.Messages.ContentBlock[]): string {
  const seen = new Map<string, string>()
  for (const block of blocks) {
    if (block.type !== 'text' || !block.citations) continue
    for (const c of block.citations as any[]) {
      if (c?.type !== 'web_search_result_location' || !c.url || seen.has(c.url)) continue
      let host = c.url
      try { host = new URL(c.url).hostname.replace(/^www\./, '') } catch {}
      seen.set(c.url, c.title ? `${c.title} (${host})` : host)
    }
  }
  if (seen.size === 0) return ''
  return `Sources: ${Array.from(seen.values()).slice(0, 4).join('; ')}`
}

// A reply's text. Cited replies come split into several text blocks
// mid-sentence, so those are joined without breaks and get a source line.
export function replyText(blocks: Anthropic.Messages.ContentBlock[]): string {
  const texts = blocks.filter((b): b is Anthropic.Messages.TextBlock => b.type === 'text')
  const cited = texts.some(b => (b.citations?.length ?? 0) > 0)
  const text = texts.map(b => b.text).join(cited ? '' : '\n\n').trim()
  if (!text) return ''
  const sources = cited ? sourcesLine(blocks) : ''
  return sources ? `${text}\n\n${sources}` : text
}
