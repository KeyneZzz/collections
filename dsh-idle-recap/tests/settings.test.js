import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { freezeSettings, resolveSettings } from '../settings.js'

const warnMessages = () => {
  const seen = []
  const warn = message => seen.push(message)
  return { seen, warn }
}

/** Full schema-resolved shape: production always hands resolveSettings a complete row. */
const fullConfig = over => ({
  sweepSeconds: 15,
  recapEnabled: true,
  recapIdleSeconds: 180,
  compactEnabled: true,
  compactIdleSeconds: 900,
  compactMinContextRatio: 0.2,
  debounceMinTurns: 3,
  debounceMinNewTokens: 5_000,
  llmMaxOutputTokens: 512,
  llmTimeoutSeconds: 60,
  llmProvider: '',
  llmModel: '',
  windowMaxTurns: 15,
  entryMaxChars: 400,
  titleEnabled: true,
  titleTargetCjkChars: 10,
  debugRoute: false,
  ...over,
})

describe('resolveSettings', () => {
  it('applies schema defaults to an empty config', () => {
    const { seen, warn } = warnMessages()
    const s = resolveSettings(fullConfig({}), warn)
    assert.equal(s.sweepMs, 15_000)
    assert.deepEqual(s.recap, { enabled: true, idleMs: 180_000 })
    assert.deepEqual(s.compact, { enabled: true, idleMs: 900_000, minContextRatio: 0.2 })
    assert.equal(s.compact.minContextRatio, 0.2)
    assert.deepEqual(s.debounce, { minTurns: 3, minNewTokens: 5_000 })
    assert.deepEqual(s.llm, { maxOutputTokens: 512, timeoutMs: 60_000, provider: '', model: '' })
    assert.deepEqual(s.window, { maxTurns: 15, entryMaxChars: 400 })
    assert.deepEqual(s.title, { enabled: true, targetCjkChars: 10 })
    assert.equal(s.debugRoute, false)
    assert.deepEqual(seen, [])
  })

  it('converts second-based tunables to the internal millisecond contract', () => {
    const s = resolveSettings({
      sweepSeconds: 10,
      recapIdleSeconds: 300,
      compactIdleSeconds: 900,
      llmTimeoutSeconds: 90,
    }, () => {})
    assert.equal(s.sweepMs, 10_000)
    assert.equal(s.recap.idleMs, 300_000)
    assert.equal(s.compact.idleMs, 900_000)
    assert.equal(s.llm.timeoutMs, 90_000)
  })

  it('falls back to defaults with a warning for invalid numbers', () => {
    const { seen, warn } = warnMessages()
    const s = resolveSettings(fullConfig({
      sweepSeconds: 0,
      recapIdleSeconds: -5,
      llmTimeoutSeconds: Number.NaN,
      entryMaxChars: 'x',
    }), warn)
    assert.equal(s.sweepMs, 15_000)
    assert.equal(s.recap.idleMs, 180_000)
    assert.equal(s.llm.timeoutMs, 60_000)
    assert.equal(s.window.entryMaxChars, 400)
    assert.equal(seen.length, 4)
  })

  it('clamps the compact ratio to (0-1]', () => {
    const warn = () => {}
    assert.equal(resolveSettings({ compactMinContextRatio: 0.5 }, warn).compact.minContextRatio, 0.5)
    assert.equal(resolveSettings({ compactMinContextRatio: 1 }, warn).compact.minContextRatio, 1)
    assert.equal(resolveSettings({ compactMinContextRatio: 0 }, warn).compact.minContextRatio, 0.2)
    assert.equal(resolveSettings({ compactMinContextRatio: 1.5 }, warn).compact.minContextRatio, 0.2)
  })

  it('requires the aux LLM route to be paired; one half falls back to the session route', () => {
    const { seen, warn } = warnMessages()
    const paired = resolveSettings(fullConfig({ llmProvider: 'a', llmModel: 'b' }), warn)
    assert.deepEqual({ provider: paired.llm.provider, model: paired.llm.model }, { provider: 'a', model: 'b' })
    assert.equal(seen.length, 0)
    const half = resolveSettings(fullConfig({ llmProvider: 'a' }), warn)
    assert.equal(half.llm.provider, '')
    assert.equal(half.llm.model, '')
    assert.equal(seen.length, 1)
  })

  it('passes debounce, window, switches and debug values through', () => {
    const s = resolveSettings(fullConfig({
      debounceMinTurns: 5,
      debounceMinNewTokens: 100_000,
      windowMaxTurns: 10,
      entryMaxChars: 200,
      recapEnabled: false,
      titleEnabled: false,
      compactEnabled: false,
      titleTargetCjkChars: 12,
      debugRoute: true,
    }), () => {})
    assert.deepEqual(s.debounce, { minTurns: 5, minNewTokens: 100_000 })
    assert.deepEqual(s.window, { maxTurns: 10, entryMaxChars: 200 })
    assert.equal(s.recap.enabled, false)
    assert.equal(s.compact.enabled, false)
    assert.deepEqual(s.title, { enabled: false, targetCjkChars: 12 })
    assert.equal(s.debugRoute, true)
  })
})

describe('freezeSettings', () => {
  it('freezes the top level and every nested group', () => {
    const s = freezeSettings(resolveSettings(fullConfig({}), () => {}))
    assert.equal(Object.isFrozen(s), true)
    for (const key of ['recap', 'compact', 'debounce', 'llm', 'window', 'title']) {
      assert.equal(Object.isFrozen(s[key]), true, key)
    }
  })
})
