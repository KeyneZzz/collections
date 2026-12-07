import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { describe, it } from 'node:test'

async function loadClient() {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const registrations = []
  const context = {
    window: { __ModuleLoader__: { load(value) { registrations.push(value) } } },
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    console,
  }
  vm.runInNewContext(source, context)
  const React = { createElement(type, props, ...children) { return { type, props: props ?? {}, children } }, useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(), useState: value => [value, () => {}], useEffect: effect => { context.effects.push(effect) } }
  context.effects = []
  const module = registrations[0].factory(name => name === 'react' ? React : undefined)
  return { module, registrations, React, effects: context.effects }
}

function textContent(tree) {
  if (Array.isArray(tree)) return tree.map(textContent).join('')
  if (tree === null || tree === undefined) return ''
  if (typeof tree !== 'object') return String(tree)
  return textContent(tree.children ?? [])
}

function findElement(tree, predicate) {
  if (Array.isArray(tree)) {
    for (const child of tree) { const found = findElement(child, predicate); if (found) return found }
    return undefined
  }
  if (!tree || typeof tree !== 'object') return undefined
  if (predicate(tree)) return tree
  for (const child of tree.children ?? []) {
    const found = findElement(child, predicate)
    if (found) return found
  }
  return undefined
}

function mountConfig(module, props) {
  const registrationsSeen = []
  const ctx = {
    locale: { register() {} },
    remote: props.remote,
    configForms: { get: () => props.form, whileServed: (_names, callback) => callback() },
    slots: { inject: (_name, callback) => callback(), register(value, component) { registrationsSeen.push({ value, component }) } },
    effect(callback) { return callback() },
    on() {},
  }
  module.apply(ctx)
  return registrationsSeen.find(item => item.value.name === 'plugins.bundle.config')?.component
}

async function cardHarness({ value, revision = 27, catalog, mutate }) {
  const { module, React, effects } = await loadClient()
  const states = []
  let stateIndex = 0
  React.useState = initial => {
    const index = stateIndex++
    if (!(index in states)) states[index] = initial
    return [states[index], update => { states[index] = typeof update === 'function' ? update(states[index]) : update }]
  }
  const snapshot = { status: 'ready', value: { sweepSeconds: 15, ...value }, revision, writable: true }
  const writes = []
  const form = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    mutate: async (ops, expectedRevision) => {
      writes.push({ ops: Array.from(ops, op => ({ op: op.op, path: Array.from(op.path), value: op.value })), expectedRevision })
      return mutate ? mutate(ops, expectedRevision) : true
    },
    set: async () => true,
  }
  const remote = {
    session: { modelCatalog: async () => ({ ok: true, value: catalog }) },
    $on() { return () => {} },
  }
  const Card = mountConfig(module, { form, remote })
  const t = key => ({ save: 'Save', followSession: 'Follow session', retry: 'Retry', discardDraft: 'Discard draft', modelSaveRejected: 'Save rejected', modelSaveFailed: 'Save failed', modelConflict: 'Model changed' }[key] ?? key)
  const render = () => { stateIndex = 0; return Card({ form, remote, t }) }
  render()
  for (const effect of effects) effect()
  await new Promise(resolve => setImmediate(resolve))
  return { render, form, remote, snapshot, writes, states, find: predicate => findElement(render(), predicate) }
}

describe('Client classic registration', () => {
  it('registers the settings card and injects the main-session remote', async () => {
    const { module, registrations } = await loadClient()
    assert.equal(registrations[0].id, 'dsh-idle-recap')
    assert.deepEqual(Array.from(module.inject), ['slots', 'locale', 'configForms', 'remote', 'remote.session'])
    const card = mountConfig(module, {
      form: { getSnapshot: () => ({ status: 'unavailable', writable: false }), subscribe: () => () => {} },
      remote: { session: { modelCatalog: async () => ({ ok: true, value: { groups: [], failures: [], routableProviders: [] } }) }, $on() {} },
    })
    assert.equal(typeof card, 'function')
  })

  it('renders grouped catalog choices and atomically saves the exact pair at draft revision', async () => {
    const harness = await cardHarness({ value: { llmProvider: '', llmModel: '' }, catalog: { groups: [{ id: 'provider-x', name: 'Provider X', models: [{ id: 'model/exact', name: 'Model Exact' }] }], failures: [], routableProviders: ['provider-x'] } })
    let tree = harness.render()
    const chooser = findElement(tree, element => element.type === 'select' && element.props.id === 'idle-recap-llm-model')
    assert.ok(chooser)
    const group = findElement(chooser.children, element => element.type === 'optgroup')
    assert.equal(group.props.label, 'Provider X')
    const option = findElement(group.children, element => element.type === 'option' && element.props.value !== '')
    assert.equal(option.props.value, JSON.stringify(['provider-x', 'model/exact']))
    chooser.props.onChange({ target: { value: option.props.value } })
    tree = harness.render()
    const selectedChooser = findElement(tree, element => element.type === 'select' && element.props.id === 'idle-recap-llm-model')
    assert.equal(selectedChooser.props.value, JSON.stringify(['provider-x', 'model/exact']))
    const save = findElement(tree, element => element.type === 'button' && element.children[0] === 'Save' && element.props.disabled === false)
    assert.ok(save)
    save.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(harness.writes, [{
      ops: [
        { op: 'set', path: ['llmProvider'], value: 'provider-x' },
        { op: 'set', path: ['llmModel'], value: 'model/exact' },
      ],
      expectedRevision: 27,
    }])
  })

  it('clears both stored route fields when Follow session is selected', async () => {
    const harness = await cardHarness({ value: { llmProvider: 'provider-old', llmModel: 'model-old' }, catalog: { groups: [{ id: 'provider-old', name: 'Old', models: [{ id: 'model-old', name: 'Old model' }] }], failures: [], routableProviders: ['provider-old'] } })
    const chooser = harness.find(element => element.type === 'select' && element.props.id === 'idle-recap-llm-model')
    chooser.props.onChange({ target: { value: '' } })
    const save = harness.find(element => element.type === 'button' && element.children[0] === 'Save' && element.props.disabled === false)
    save.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(harness.writes, [{ ops: [{ op: 'set', path: ['llmProvider'], value: '' }, { op: 'set', path: ['llmModel'], value: '' }], expectedRevision: 27 }])
  })

  it('retains an unavailable old pair in the chooser', async () => {
    const unavailable = await cardHarness({ value: { llmProvider: 'provider-gone', llmModel: 'model-gone' }, catalog: { groups: [{ id: 'provider-live', name: 'Live', models: [{ id: 'model-live', name: 'Live model' }] }], failures: [], routableProviders: ['provider-live'] } })
    let chooser = unavailable.find(element => element.type === 'select' && element.props.id === 'idle-recap-llm-model')
    const oldOption = findElement(chooser.children, element => element.type === 'option' && element.props.value === JSON.stringify(['provider-gone', 'model-gone']))
    assert.ok(oldOption)
    assert.match(String(oldOption.children[0]), /provider-gone \/ model-gone/)

  })

  it('retains rejected saves and protects a changed revision until the draft is discarded', async () => {
    const rejected = await cardHarness({ value: { llmProvider: '', llmModel: '' }, mutate: () => false, catalog: { groups: [{ id: 'provider-x', name: 'Provider X', models: [{ id: 'model-exact', name: 'Exact' }] }], failures: [], routableProviders: ['provider-x'] } })
    let chooser = rejected.find(element => element.type === 'select' && element.props.id === 'idle-recap-llm-model')
    const modelValue = JSON.stringify(['provider-x', 'model-exact'])
    chooser.props.onChange({ target: { value: modelValue } })
    let save = rejected.find(element => element.type === 'button' && element.children[0] === 'Save' && element.props.disabled === false)
    save.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    chooser = rejected.find(element => element.type === 'select' && element.props.id === 'idle-recap-llm-model')
    assert.equal(chooser.props.value, modelValue)
    assert.match(textContent(rejected.find(element => element.props.id === 'idle-recap-llm-model-status')), /Save rejected/)

    const conflict = await cardHarness({ value: { llmProvider: '', llmModel: '' }, catalog: { groups: [{ id: 'provider-x', name: 'Provider X', models: [{ id: 'model-exact', name: 'Exact' }] }], failures: [], routableProviders: ['provider-x'] } })
    chooser = conflict.find(element => element.type === 'select' && element.props.id === 'idle-recap-llm-model')
    chooser.props.onChange({ target: { value: modelValue } })
    conflict.snapshot.revision = 28
    save = conflict.find(element => element.type === 'button' && element.children[0] === 'Save')
    assert.equal(save.props.disabled, true)
    const discard = conflict.find(element => element.type === 'button' && element.children[0] === 'Discard draft')
    assert.ok(discard)
    discard.props.onClick()
    chooser = conflict.find(element => element.type === 'select' && element.props.id === 'idle-recap-llm-model')
    assert.equal(chooser.props.value, '')
  })
})
