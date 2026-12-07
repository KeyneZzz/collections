import test from 'node:test'
import assert from 'node:assert/strict'
import { admissionStatus, createSessionRepository, sessionAccessStatus, trustedAdmission } from '../api-policy.js'

function fakeTable() {
  const values = new Map()
  return {
    values,
    get: key => values.get(key),
    async put(key, value) { await new Promise(resolve => setTimeout(resolve, 2)); values.set(key, value) },
  }
}

test('checks Host/Origin rejection before credential admission', () => {
  let admitted = false
  const result = trustedAdmission({
    requestRejection: () => 403,
    admit: () => { admitted = true; return { peer: { principal: { kind: 'owner' } } } },
  }, { headers: { origin: 'https://attacker.invalid' } })
  assert.equal(result.rejection, 403)
  assert.equal(admitted, false)
})

test('rejects connection admission failures, non-owner peers, and admits owner', () => {
  assert.equal(admissionStatus({ rejection: 401 }), 401)
  assert.equal(admissionStatus({ rejection: 403 }), 403)
  assert.equal(admissionStatus({ peer: { principal: { kind: 'viewer' } } }), 403)
  assert.equal(admissionStatus({ peer: { principal: { kind: 'owner' } } }), undefined)
})

test('session authorization rejects cross-principal access and mismatched live session IDs', () => {
  assert.equal(sessionAccessStatus({ kind: 'viewer' }, 'session-a', { id: 'session-a' }), 403)
  assert.equal(sessionAccessStatus({ kind: 'owner' }, 'session-a', undefined), 404)
  assert.equal(sessionAccessStatus({ kind: 'owner' }, 'session-a', { id: 'session-b' }), 404)
  assert.equal(sessionAccessStatus({ kind: 'owner' }, 'session-a', { id: 'session-a' }), undefined)
})

test('serializes concurrent saves and rejects stale revision with latest value', async () => {
  const table = fakeTable()
  const repo = createSessionRepository(table)
  const [first, second] = await Promise.all([
    repo.save('session-a', 'first', 0),
    repo.save('session-a', 'second', 0),
  ])
  assert.equal([first, second].filter(value => !value.conflict).length, 1)
  assert.equal([first, second].filter(value => value.conflict).length, 1)
  const saved = first.conflict ? second.current : first.current
  assert.equal(saved.revision, 1)
  assert.ok(['first', 'second'].includes(saved.instruction))
  const conflict = await repo.save('session-a', 'stale', 0)
  assert.equal(conflict.conflict, true)
  assert.equal(conflict.current.revision, 1)
  assert.equal((await repo.save('session-a', saved.instruction, 1)).current.revision, 1)
})

test('serializes independent session records without cross-session leakage', async () => {
  const repo = createSessionRepository(fakeTable())
  await Promise.all([repo.save('session-a', 'A', 0), repo.save('session-b', 'B', 0)])
  assert.equal(repo.get('session-a').instruction, 'A')
  assert.equal(repo.get('session-b').instruction, 'B')
})

test('rejects missing revision and oversized save without writing', async () => {
  const repo = createSessionRepository(fakeTable())
  assert.equal((await repo.save('session-a', 'x', undefined)).conflict, true)
  await assert.rejects(repo.save('session-a', 'x'.repeat(16_001), 0), RangeError)
  assert.equal(repo.get('session-a').revision, 0)
})

test('close drains accepted writes and synchronously rejects new writes', async () => {
  const table = fakeTable()
  const repo = createSessionRepository(table)
  const inFlight = repo.save('session-a', 'accepted before close', 0)
  const closing = repo.close()
  await assert.rejects(repo.save('session-a', 'arrived after close', 0), /repository is closed/)
  await Promise.all([inFlight, closing])
  assert.equal(repo.get('session-a').instruction, 'accepted before close')
  assert.equal(repo.get('session-a').revision, 1)
})
