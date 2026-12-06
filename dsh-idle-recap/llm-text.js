/**
 * Model-reply text handling for dsh-idle-recap.
 *
 * Prompt construction, title normalization, and tolerant parsing of the
 * auxiliary LLM's reply. Pure functions over strings; the only shared helper
 * is boundText from the observation module.
 */

import { boundText } from './observe.js'

const TITLE_MAX_BYTES = 80

/** Length-aware summary instruction; word targets mirror the official 2:1 CJK:word ratio. */
export function systemPrompt(titleTargetCjkChars, askTitle) {
  return [
    'You summarize what was recently done in an AI coding-agent session.',
    'Input: a JSON array of recent conversation turns, oldest first.',
    'Each turn has the human request ("user") and usually the turn\'s final assistant reply ("assistant").',
    'A missing "assistant", or one flagged "interrupted", means that turn produced no settled reply.',
    'Reply with ONLY one JSON object, no markdown fence, no commentary, in exactly this form:',
    askTitle
      ? '{"title": "<one-line session title>", "recap": "<1-3 sentence summary of what was recently accomplished>"}'
      : '{"recap": "<1-3 sentence summary of what was recently accomplished>"}',
    'Write in the dominant language of the activity entries.',
    ...(askTitle
      ? [`"title" is a concise conversation title: plain text on one line, no quotes, prefix, explanation, or Markdown. Aim for about ${Math.ceil(titleTargetCjkChars / 2)} words in non-CJK languages or ${titleTargetCjkChars} CJK characters.`]
      : []),
    '"recap" states outcomes — files changed, decisions made, results produced — not process narration.',
  ].join('\n')
}

/** Normalize a model-proposed title into one bounded plain line. */
export function normalizeTitle(raw) {
  const line = String(raw)
    .replace(/```[a-z]*\s*/gi, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/^["'“”«»\s]+|["'“”«»\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (line.length === 0) return ''
  const bytes = Buffer.from(line, 'utf8')
  if (bytes.length <= TITLE_MAX_BYTES) return line
  let cut = line.length
  while (cut > 1 && Buffer.from(line.slice(0, cut), 'utf8').length > TITLE_MAX_BYTES) cut -= 1
  return `${line.slice(0, cut).trimEnd()}…`
}

/** Parse the model reply into `{ title?, recap }`, tolerating fenced or noisy output. */
export function parseReply(text) {
  const trimmed = text.replace(/```(?:json)?/gi, '').trim()
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1))
      if (typeof parsed === 'object' && parsed !== null) {
        const recap = typeof parsed.recap === 'string' ? parsed.recap.trim() : ''
        const title = typeof parsed.title === 'string' ? normalizeTitle(parsed.title) : ''
        if (recap.length > 0 || title.length > 0) return { recap, title }
      }
    } catch {
      // fall through to plain-text treatment
    }
  }
  const plain = boundText(text, 600)
  return plain.length > 0 ? { recap: plain, title: '' } : { recap: '', title: '' }
}
