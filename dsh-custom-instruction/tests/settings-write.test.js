import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

let script
let registration
let sandbox

before(async () => {
  script = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  sandbox = {
    Number,
    Promise,
    window: {
      __ModuleLoader__: {
        load(value) { registration = value },
      },
    },
  }
  vm.runInNewContext(script, sandbox, { filename: 'client.js' })
})

test('classic client script registers and fences model-rule writes at draft revision', async () => {
  assert.equal(registration?.id, 'dsh-custom-instruction')
  const mutate = sandbox.dshCustomInstructionMutateModelRulesAtRevision
  assert.equal(typeof mutate, 'function')

  const calls = []
  let currentRevision = 12
  const form = {
    async mutate(ops, expectedRevision) {
      calls.push({ ops, expectedRevision })
      if (expectedRevision !== currentRevision) return false
      currentRevision++
      return true
    },
    async set() { throw new Error('set() must not be used for a revision-fenced draft') },
  }

  const serialized = JSON.stringify([{ provider: 'p', model: 'm', instructions: 'new' }])
  assert.equal(await mutate(form, serialized, 11), false)
  assert.equal(currentRevision, 12)
  assert.equal(calls[0].expectedRevision, 11)
  assert.equal(calls[0].ops.length, 1)
  assert.equal(calls[0].ops[0].op, 'set')
  assert.deepEqual(Array.from(calls[0].ops[0].path), ['modelRules'])
  assert.equal(calls[0].ops[0].value, serialized)
  assert.equal(await mutate(form, serialized, 12), true)
  assert.equal(currentRevision, 13)
})

test('model-rule mutation refuses a draft without a captured revision', async () => {
  let called = false
  const form = { mutate() { called = true; return Promise.resolve(true) } }
  assert.equal(await sandbox.dshCustomInstructionMutateModelRulesAtRevision(form, '[]', undefined), false)
  assert.equal(called, false)
})
