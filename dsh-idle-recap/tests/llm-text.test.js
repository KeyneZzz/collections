import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { normalizeTitle, parseReply, systemPrompt } from '../llm-text.js'

describe('normalizeTitle', () => {
  it('strips code fences, newlines and wrapping quotes', () => {
    assert.equal(normalizeTitle('```bash\n"my title"\n```'), 'my title')
    assert.equal(normalizeTitle('“hello\nworld”'), 'hello world')
  })
  it('returns empty for a blank proposal', () => {
    assert.equal(normalizeTitle('  \n``` ``` '), '')
  })
  it('caps the UTF-8 byte length at 80 with an ellipsis', () => {
    const out = normalizeTitle('一'.repeat(40))
    assert.equal(out.endsWith('…'), true)
    assert.ok(Buffer.from(out, 'utf8').length <= 81)
    assert.equal(Buffer.from(out.slice(0, -1), 'utf8').length <= 80, true)
  })
})

describe('systemPrompt', () => {
  it('asks for title and recap when the title is not pinned', () => {
    const prompt = systemPrompt(10, true)
    assert.ok(prompt.includes('"title"'))
    assert.ok(prompt.includes('"recap"'))
    assert.ok(prompt.includes('5 words'))
    assert.ok(prompt.includes('10 CJK characters'))
  })
  it('asks for recap only when the title is pinned', () => {
    const prompt = systemPrompt(10, false)
    assert.ok(prompt.includes('"recap"'))
    assert.equal(prompt.includes('"title"'), false)
  })
})

describe('parseReply', () => {
  it('reads title and recap from a clean JSON reply', () => {
    const { recap, title } = parseReply('{"title": "my title", "recap": "did things"}')
    assert.deepEqual({ recap, title }, { recap: 'did things', title: 'my title' })
  })
  it('tolerates fenced or noisy output around the JSON object', () => {
    const { recap, title } = parseReply('```json\nSure! {"title": "t", "recap": "r"}\n```')
    assert.deepEqual({ recap, title }, { recap: 'r', title: 't' })
  })
  it('falls back to the plain text as the recap when no JSON parses', () => {
    const { recap, title } = parseReply('just did stuff, no json here')
    assert.equal(recap, 'just did stuff, no json here')
    assert.equal(title, '')
  })
  it('normalizes the title field through normalizeTitle', () => {
    // Reply-level fence stripping runs first, so the backticks never reach normalizeTitle.
    const { title } = parseReply('{"title": "```x``` wrapped", "recap": "r"}')
    assert.equal(title, 'x wrapped')
  })
  it('returns empty fields for an empty reply', () => {
    assert.deepEqual(parseReply(''), { recap: '', title: '' })
  })
})
