import test from 'node:test'
import assert from 'node:assert/strict'
import { contentRevision, modelRuleKey, normalizeInstruction, normalizeModelRules, reconcileInstructions, SESSION_LIMIT } from '../policy.js'

const session = 'session-alpha'
const selection = { provider: 'provider-a', model: 'model-a' }
const ruleA = (instructions = 'Follow A') => ({ provider: 'provider-a', model: 'model-a', instructions, key: 'model:provider-a/model-a', revision: contentRevision(instructions) })
const source = (action, ruleKey, revision, ownerSessionId = session, extra = {}) => ({
  kind: 'dsh-custom-instruction', ownerSessionId, action, ruleKey, revision, ...extra,
})
const message = (id, text, src) => ({ id, role: 'user', content: [{ type: 'text', text }], source: src })

test('normalizes line endings, trims, and bounds instruction content', () => {
  assert.equal(normalizeInstruction('  alpha\r\nbeta  '), 'alpha\nbeta')
  assert.throws(() => normalizeInstruction('x'.repeat(SESSION_LIMIT + 1)), RangeError)
  assert.throws(() => normalizeInstruction(null), TypeError)
})

test('provider/model identity remains exact even when identifiers contain separators', () => {
  assert.notEqual(modelRuleKey('a/b', 'c'), modelRuleKey('a', 'b/c'))
  assert.equal(modelRuleKey('provider-a', 'model-a'), 'model:provider-a/model-a')
})

test('model rules reject malformed JSON, duplicates, incomplete and empty rows', () => {
  assert.deepEqual(normalizeModelRules('{'), [])
  const parsed = normalizeModelRules(JSON.stringify([
    { provider: ' p ', model: ' m ', instructions: 'do it' },
    { provider: 'p', model: 'm', instructions: 'duplicate' },
    { provider: 'p', model: '', instructions: 'incomplete' },
    { provider: 'p', model: 'n', instructions: '  ' },
  ]))
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].provider, 'p')
  assert.equal(parsed[0].model, 'm')
})

test('injects session rule before selected model rule and marks applicability', () => {
  const added = reconcileInstructions({
    sessionId: session,
    selection,
    sessionRecord: { instruction: 'Be detailed' },
    modelRules: [ruleA()],
    messages: [],
  })
  assert.equal(added.length, 2)
  assert.ok(added.every(item => typeof item.id === 'string' && item.id.length > 0))
  assert.equal(new Set(added.map(item => item.id)).size, 2)
  assert.match(added[0].content[0].text, /session ID: session-alpha/)
  assert.match(added[0].content[0].text, /优先于模型专属指令/)
  assert.match(added[1].content[0].text, /provider-a\/model-a/)
  assert.match(added[1].content[0].text, /若当前模型不是 provider-a\/model-a，请忽略本段/)
})

test('does not repeat visible rules on later steps or A-B-A switches', () => {
  const a = ruleA()
  const first = reconcileInstructions({ sessionId: session, selection, sessionRecord: { instruction: 'S' }, modelRules: [a], messages: [] })
  const visible = [message('1', '', first[0].source), message('2', '', first[1].source)]
  assert.deepEqual(reconcileInstructions({ sessionId: session, selection, sessionRecord: { instruction: 'S' }, modelRules: [a], messages: visible }), [])
  assert.deepEqual(reconcileInstructions({ sessionId: session, selection: { provider: 'provider-b', model: 'model-b' }, sessionRecord: { instruction: 'S' }, modelRules: [a], messages: visible }), [])
  assert.deepEqual(reconcileInstructions({ sessionId: session, selection, sessionRecord: { instruction: 'S' }, modelRules: [a], messages: visible }), [])
})

test('compact recovery reinjects when rule is absent from visible surface', () => {
  const added = reconcileInstructions({ sessionId: session, selection, sessionRecord: { instruction: 'S' }, modelRules: [ruleA()], messages: [] })
  assert.equal(added.length, 2)
})

test('updates supersede old visible text without deleting or rewriting it', () => {
  const old = message('old', 'old text', source('apply', 'session:session-alpha', contentRevision('old')))
  const added = reconcileInstructions({ sessionId: session, selection: { provider: 'x', model: 'y' }, sessionRecord: { instruction: 'new text' }, modelRules: [], messages: [old] })
  assert.equal(added.length, 1)
  assert.match(added[0].content[0].text, /替代 .* 的旧版本/)
  assert.equal(added[0].source.action, 'apply')
})

test('clearing session instruction explicitly revokes previous visible instruction', () => {
  const old = message('old', 'old text', source('apply', 'session:session-alpha', contentRevision('old')))
  const added = reconcileInstructions({ sessionId: session, selection, sessionRecord: { instruction: '' }, modelRules: [], messages: [old] })
  assert.equal(added.length, 1)
  assert.equal(added[0].source.action, 'revoke')
  assert.match(added[0].content[0].text, /历史中较早的该指令已失效/)
})

test('deleting a model rule revokes its visible old instruction even on another model', () => {
  const old = message('old-model', 'old model text', source('apply', 'model:provider-a/model-a', 'rev1', session, { ruleType: 'model' }))
  const added = reconcileInstructions({ sessionId: session, selection: { provider: 'provider-b', model: 'model-b' }, sessionRecord: { instruction: '' }, modelRules: [], messages: [old] })
  assert.equal(added.length, 1)
  assert.equal(added[0].source.action, 'revoke')
  assert.match(added[0].content[0].text, /模型规则已从配置中删除/)
})

test('changing inactive model rule waits until that exact provider/model is selected', () => {
  const old = message('old-model', 'old model text', source('apply', 'model:provider-a/model-a', 'old', session, { ruleType: 'model' }))
  assert.deepEqual(reconcileInstructions({
    sessionId: session,
    selection: { provider: 'provider-b', model: 'model-b' },
    sessionRecord: { instruction: '' },
    modelRules: [ruleA('new version')],
    messages: [old],
  }), [])
  const added = reconcileInstructions({
    sessionId: session,
    selection,
    sessionRecord: { instruction: '' },
    modelRules: [ruleA('new version')],
    messages: [old],
  })
  assert.equal(added.length, 1)
  assert.match(added[0].content[0].text, /替代 .* 的旧版本/)
})

test('fork never adopts parent config and emits one revocation per inherited directive', () => {
  const inherited = message('parent-directive', 'secret instruction', source('apply', 'session:parent', 'rev', 'parent-session'))
  const first = reconcileInstructions({ sessionId: 'fork-1', selection, sessionRecord: { instruction: '' }, modelRules: [ruleA()], messages: [inherited] })
  assert.equal(first.length, 2)
  assert.equal(first[0].source.action, 'fork-revoke')
  assert.equal(first[0].source.ownerSessionId, 'fork-1')
  assert.match(first[0].content[0].text, /不继承原会话/)
  const repeated = reconcileInstructions({ sessionId: 'fork-1', selection, sessionRecord: { instruction: '' }, modelRules: [ruleA()], messages: [inherited, first[0], first[1]] })
  assert.deepEqual(repeated, [])
})

test('fork does not copy session configuration by identity', () => {
  const added = reconcileInstructions({ sessionId: 'new-id', selection, sessionRecord: { instruction: '' }, modelRules: [], messages: [] })
  assert.deepEqual(added, [])
})

test('same-session revocation removes active state and allows reapplication only when desired', () => {
  const applied = message('a', '', source('apply', 'session:session-alpha', 'rev'))
  const revoked = message('r', '', source('revoke', 'session:session-alpha', 'rev'))
  assert.equal(reconcileInstructions({ sessionId: session, selection, sessionRecord: { instruction: '' }, modelRules: [], messages: [applied, revoked] }).length, 0)
  const enabledAgain = reconcileInstructions({ sessionId: session, selection, sessionRecord: { instruction: 'new' }, modelRules: [], messages: [applied, revoked] })
  assert.equal(enabledAgain.length, 1)
  assert.equal(enabledAgain[0].source.action, 'apply')
})
