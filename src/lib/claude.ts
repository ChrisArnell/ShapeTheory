// The Claude model used by every API route. Change it here to switch models.
// Claude Opus 5.5 always thinks before answering, and its thinking counts
// toward max_tokens, so routes keep max_tokens well above the reply length.
export const CLAUDE_MODEL = 'claude-opus-5-5'
