import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { contentRevision, normalizeInstruction, normalizeModelRules, reconcileInstructions, SESSION_LIMIT } from './policy.js'
import { admissionStatus, createSessionRepository, sessionAccessStatus, trustedAdmission } from './api-policy.js'

export const Config = z.object({
  // The package-owned editor provides a rule list; the profile stores its lossless JSON.
  modelRules: z.string().default('[]').description('Provider/model instruction rules managed in the plugin panel').volatile(),
})

export const inject = ['sessions', 'storageDomain', 'connection', 'webServer']

const PLUGIN_ID = 'dsh-custom-instruction'
const ROUTE = '/plugins/dsh-custom-instruction/session'
const SESSION_DOMAIN = defineDomain({
  name: 'dsh_custom_instruction',
  version: 1,
  layout: 'per-record',
  tables: {
    sessions: domainTable(zod.object({
      instruction: zod.string().max(SESSION_LIMIT),
      revision: zod.number().int().nonnegative(),
      updatedAt: zod.number().nonnegative(),
    })),
  },
})

function readBody(req, maxBytes = 70_000) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    let tooLarge = false
    req.on('data', chunk => {
      size += chunk.length
      if (size > maxBytes) tooLarge = true
      else chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) return reject(Object.assign(new Error('request body too large'), { status: 413 }))
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }
      catch { reject(Object.assign(new Error('invalid JSON body'), { status: 400 })) }
    })
    req.on('error', reject)
  })
}

function respond(res, status, body) {
  const json = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(json),
  })
  res.end(json)
}

function sourceMessages(session) {
  // deriveMessages follows the canonical live surface and includes plugin
  // message projections without reading deprecated event snapshots.
  return session.deriveMessages().filter(message => message?.role === 'user')
}

function sessionEffective(record, messages, sessionId) {
  const key = `session:${sessionId}`
  let revision
  for (const message of messages) {
    const source = message?.source
    if (source?.kind !== 'dsh-custom-instruction' || source.ownerSessionId !== sessionId || source.ruleKey !== key) continue
    if (source.action === 'apply') revision = source.revision
    else if (source.action === 'revoke') revision = undefined
  }
  const current = normalizeInstruction(record?.instruction ?? '')
  return current.length === 0 ? revision === undefined : revision === contentRevision(current)
}

function authorizeOwner(ctx, req) {
  // Check Connection's Host/Origin and browser-auth policy before resolving
  // the credential to a Peer. Owner is the only principal granted here.
  const request = { headers: req.headers }
  const admission = trustedAdmission(ctx.connection, request)
  const status = admissionStatus(admission)
  return status === undefined ? { peer: admission.peer } : { status }
}

export function apply(ctx, config) {
  let sessionDomain
  let repository
  let disposed = false
  let warnedStorage = false
  let disposeRoute
  const ready = ctx.storageDomain.open(SESSION_DOMAIN).then(domain => {
    sessionDomain = domain
    repository = createSessionRepository(domain.table('sessions'))
    return domain
  })

  const onPreStep = async ({ agent, signal, step, modelSelection }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted) return decision
    // Never start a model turn solely because a directive exists.
    if (step === 1 && decision.messages.length === 0) return decision
    try { await ready } catch (error) {
      if (!warnedStorage) {
        warnedStorage = true
        ctx.logger.warn(`${PLUGIN_ID}: storage is unavailable; skipping instruction injection: %o`, error)
      }
      return decision
    }
    signal.throwIfAborted()
    const session = agent.session
    const sessionId = String(session.id)
    const allVisible = sourceMessages(session)
    const ids = new Set(allVisible.map(message => message.id))
    for (const message of decision.messages) if (!ids.has(message.id)) allVisible.push(message)
    const rules = normalizeModelRules(config.modelRules?.get?.() ?? config.modelRules)
    const added = reconcileInstructions({
      sessionId,
      selection: modelSelection,
      sessionRecord: repository.get(sessionId),
      modelRules: rules,
      messages: allVisible,
    })
    if (added.length === 0) return decision
    return { ...decision, messages: [...decision.messages, ...added] }
  }

  const disposePreStep = ctx.on('agent/pre-step', onPreStep)
  disposeRoute = ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE,
    handler: async (req, res) => {
      const access = authorizeOwner(ctx, req)
      if (!access.peer) return respond(res, access.status, { error: 'access denied' })
      try { await ready } catch (error) {
        ctx.logger.warn(`${PLUGIN_ID}: session API unavailable because storage failed: %o`, error)
        return respond(res, 503, { error: 'storage unavailable' })
      }
      if (disposed) return respond(res, 503, { error: 'plugin is stopping' })
      const url = new URL(req.url ?? '/', 'http://localhost')
      const match = url.pathname.match(/^\/plugins\/dsh-custom-instruction\/session\/([^/]+)$/)
      if (!match) return respond(res, 404, { error: 'not found' })
      let sessionId
      try { sessionId = decodeURIComponent(match[1]) } catch { return respond(res, 400, { error: 'invalid session id' }) }
      if (!sessionId || sessionId.length > 256) return respond(res, 400, { error: 'invalid session id' })
      const session = ctx.sessions.get(sessionId)
      const accessStatus = sessionAccessStatus(access.peer.principal, sessionId, session)
      if (accessStatus !== undefined) return respond(res, accessStatus, { error: accessStatus === 404 ? 'session not found' : 'access denied' })
      const record = repository.get(sessionId)
      if (req.method === 'GET') {
        return respond(res, 200, {
          instruction: record.instruction,
          revision: record.revision,
          status: sessionEffective(record, sourceMessages(session), sessionId) ? 'effective' : 'pending',
        })
      }
      if (req.method !== 'PUT') return respond(res, 405, { error: 'method not allowed' })
      if (String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/json') return respond(res, 415, { error: 'application/json required' })
      try {
        const body = await readBody(req)
        if (disposed) return respond(res, 503, { error: 'plugin is stopping' })
        if (!body || typeof body !== 'object' || Array.isArray(body)) return respond(res, 400, { error: 'invalid request' })
        // Keep this guard adjacent to save(): the repository enqueues synchronously
        // before yielding, so teardown either drains this write or rejects it.
        const save = repository.save(sessionId, body.instruction, body.expectedRevision)
        const result = await save
        if (result.conflict) return respond(res, 409, {
          error: 'revision conflict',
          instruction: result.current.instruction,
          revision: result.current.revision,
        })
        return respond(res, 200, {
          instruction: result.current.instruction,
          revision: result.current.revision,
          status: sessionEffective(result.current, sourceMessages(session), sessionId) ? 'effective' : 'pending',
        })
      } catch (error) {
        return respond(res, error?.status ?? (error instanceof RangeError ? 413 : 400), { error: String(error?.message ?? error) })
      }
    },
  })

  return ctx.effect(() => async () => {
    disposed = true
    disposePreStep()
    disposeRoute()
    await ready.catch(() => {})
    await repository?.close()
    await sessionDomain?.close()
  }, `${PLUGIN_ID} lifecycle`)
}
