import { createHash, randomUUID } from 'node:crypto'

export const SOURCE_KIND = 'dsh-custom-instruction'
export const SESSION_LIMIT = 16_000
export const MODEL_RULES_LIMIT = 64

export function normalizeInstruction(value, limit = SESSION_LIMIT) {
  if (typeof value !== 'string') throw new TypeError('instruction must be a string')
  const text = value.replace(/\r\n?/g, '\n').trim()
  if (text.length > limit) throw new RangeError(`instruction exceeds ${limit} characters`)
  return text
}

export function normalizeModelRules(input) {
  if (typeof input !== 'string') return []
  let parsed
  try { parsed = JSON.parse(input) } catch { return [] }
  if (!Array.isArray(parsed) || parsed.length > MODEL_RULES_LIMIT) return []
  const seen = new Set()
  const result = []
  for (const candidate of parsed) {
    if (!candidate || typeof candidate !== 'object') continue
    const provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : ''
    const model = typeof candidate.model === 'string' ? candidate.model.trim() : ''
    let instructions
    try { instructions = normalizeInstruction(candidate.instructions) } catch { continue }
    const key = modelRuleKey(provider, model)
    if (!provider || !model || !instructions || seen.has(key)) continue
    seen.add(key)
    result.push({ provider, model, instructions, key, revision: contentRevision(instructions) })
  }
  return result
}

export function contentRevision(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function modelRuleKey(provider, model) {
  return `model:${encodeURIComponent(provider)}/${encodeURIComponent(model)}`
}

function activeByKey(messages, sessionId) {
  const state = new Map()
  for (const message of messages) {
    const source = message?.source
    if (source?.kind !== SOURCE_KIND || source.ownerSessionId !== sessionId || !source.ruleKey) continue
    if (source.action === 'apply') state.set(source.ruleKey, { source, message })
    else if (source.action === 'revoke') state.delete(source.ruleKey)
  }
  return state
}

function textBlock(text) { return [{ type: 'text', text }] }

function applyMessage(sessionId, rule, previous) {
  const supersedes = previous
    ? `\n\n本条指令替代 ${rule.label} 的旧版本；此前相同规则的版本均已撤销。`
    : ''
  let text
  if (rule.type === 'model') {
    text = `模型专属指令\n\n由于当前会话正在使用模型 ${rule.provider}/${rule.model}，需要遵循以下模型专属指令。若当前模型不是 ${rule.provider}/${rule.model}，请忽略本段。\n\n${rule.instructions}${supersedes}`
  } else {
    text = `当前会话专属指令（session ID: ${sessionId}）\n\n本会话级指令优先于模型专属指令；若模型专属指令与本段冲突，遵循本段。它只适用于当前会话，不自动适用于 fork 或 subagent。\n\n${rule.instructions}${supersedes}`
  }
  return {
    id: randomUUID(),
    role: 'user',
    content: textBlock(text),
    source: {
      kind: SOURCE_KIND,
      ownerSessionId: sessionId,
      action: 'apply',
      ruleKey: rule.key,
      ruleType: rule.type,
      revision: rule.revision,
      ...(rule.type === 'model' ? { provider: rule.provider, model: rule.model } : {}),
    },
  }
}

function revokeMessage(sessionId, previous, reason) {
  return {
    id: randomUUID(),
    role: 'user',
    content: textBlock(`自定义指令已撤销：${previous.source.ruleKey}。历史中较早的该指令已失效，不要再遵循它。${reason ? ` ${reason}` : ''}`),
    source: {
      kind: SOURCE_KIND,
      ownerSessionId: sessionId,
      action: 'revoke',
      ruleKey: previous.source.ruleKey,
      ruleType: previous.source.ruleType,
      revision: previous.source.revision,
    },
  }
}

function forkRevocations(sessionId, messages) {
  const inherited = new Map()
  const alreadyRevoked = new Set()
  for (const message of messages) {
    const source = message?.source
    if (source?.kind !== SOURCE_KIND) continue
    if (source.action === 'fork-revoke' && source.targetMessageId) alreadyRevoked.add(source.targetMessageId)
    if (source.action === 'apply' && source.ownerSessionId !== sessionId) inherited.set(message.id, { message, source })
  }
  const result = []
  for (const [messageId, item] of inherited) {
    if (!messageId || alreadyRevoked.has(messageId)) continue
    result.push({
      id: randomUUID(),
      role: 'user',
      content: textBlock(`此 fork 会话不继承原会话的 custom-instruction。来自 session ${item.source.ownerSessionId} 的历史指令（${item.source.ruleKey}）在本会话中已失效，请忽略。`),
      source: {
        kind: SOURCE_KIND,
        ownerSessionId: sessionId,
        action: 'fork-revoke',
        targetMessageId: messageId,
        ruleKey: item.source.ruleKey,
        revision: item.source.revision,
      },
    })
  }
  return result
}

/**
 * Reconcile desired instructions against model-visible plugin messages.
 * The session surface, not process memory or the full event log, is authoritative.
 */
export function reconcileInstructions({ sessionId, selection, sessionRecord, modelRules, messages }) {
  const existing = Array.isArray(messages) ? messages : []
  const output = forkRevocations(sessionId, existing)
  const active = activeByKey(existing, sessionId)
  const desired = new Map()

  const sessionText = normalizeInstruction(sessionRecord?.instruction ?? '')
  if (sessionText) desired.set(`session:${sessionId}`, {
    key: `session:${sessionId}`,
    type: 'session',
    instructions: sessionText,
    revision: contentRevision(sessionText),
    label: `session:${sessionId}`,
  })

  const provider = selection?.provider
  const model = selection?.model
  const selectedModelKey = provider && model ? modelRuleKey(provider, model) : undefined
  const matchingModel = selectedModelKey ? modelRules.find(rule => rule.key === selectedModelKey) : undefined
  if (matchingModel) desired.set(matchingModel.key, {
    ...matchingModel,
    type: 'model',
    label: `${matchingModel.provider}/${matchingModel.model}`,
  })

  const configuredModelKeys = new Set(modelRules.map(rule => rule.key))
  for (const [key, previous] of active) {
    if (key.startsWith('model:') && !configuredModelKeys.has(key)) {
      output.push(revokeMessage(sessionId, previous, '该模型规则已从配置中删除。'))
      active.delete(key)
    }
  }

  for (const [key, rule] of desired) {
    const previous = active.get(key)
    if (previous?.source.revision === rule.revision) continue
    output.push(applyMessage(sessionId, rule, previous))
    active.set(key, { source: { ruleKey: key, revision: rule.revision } })
  }

  const configuredSessionKey = `session:${sessionId}`
  for (const [key, previous] of active) {
    if (key.startsWith('session:') && key !== configuredSessionKey) continue
    if (key === configuredSessionKey && !desired.has(key)) output.push(revokeMessage(sessionId, previous, '会话指令已清空。'))
  }

  // Session data is per-id. Inherited model rules are handled only by the
  // explicit fork revocation above and are never considered active local rules.
  return output
}

export function hasEffectiveSessionInstruction(messages, sessionId, revision) {
  return activeByKey(messages, sessionId).get(`session:${sessionId}`)?.source.revision === revision
}
