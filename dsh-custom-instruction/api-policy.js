import { normalizeInstruction, SESSION_LIMIT } from './policy.js'

export function trustedAdmission(connection, request) {
  const rejection = connection.requestRejection(request)
  return rejection === undefined ? connection.admit(request) : { rejection }
}

export function admissionStatus(admission) {
  if (!admission || 'rejection' in admission) return admission?.rejection ?? 403
  return admission.peer?.principal?.kind === 'owner' ? undefined : 403
}

export function sessionAccessStatus(principal, requestedId, session) {
  if (principal?.kind !== 'owner') return 403
  if (!session || String(session.id) !== requestedId) return 404
  return undefined
}

/** Serialize revision-CAS writes per session over a synchronous-read KV table. */
export function createSessionRepository(table) {
  const writes = new Map()
  let closed = false
  const get = id => table.get(id) ?? { instruction: '', revision: 0, updatedAt: 0 }
  const save = (id, rawText, expectedRevision) => {
    if (closed) return Promise.reject(Object.assign(new Error('session repository is closed'), { status: 503 }))
    const prior = writes.get(id) ?? Promise.resolve()
    const current = prior.catch(() => {}).then(async () => {
      const record = get(id)
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== record.revision) return { conflict: true, current: record }
      const instruction = normalizeInstruction(rawText, SESSION_LIMIT)
      if (instruction === record.instruction) return { conflict: false, current: record }
      const next = { instruction, revision: record.revision + 1, updatedAt: Date.now() }
      await table.put(id, next)
      return { conflict: false, current: next }
    })
    writes.set(id, current)
    current.finally(() => { if (writes.get(id) === current) writes.delete(id) }).catch(() => {})
    return current
  }
  const drain = () => Promise.allSettled([...writes.values()])
  const close = () => {
    closed = true
    return drain()
  }
  return { get, save, drain, close }
}
