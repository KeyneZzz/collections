import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

let sandbox
let registration
before(async () => {
  const script = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  sandbox = { Number, Promise, window: { __ModuleLoader__: { load(value) { registration = value } } } }
  vm.runInNewContext(script, sandbox, { filename: 'client.js' })
})

test('chooser pair values round-trip exact provider and model IDs', () => {
  const value = sandbox.dshCustomInstructionPairValue('provider.with/slash', 'model:terra/v2')
  assert.equal(value, JSON.stringify(['provider.with/slash', 'model:terra/v2']))
  assert.equal(JSON.stringify(sandbox.dshCustomInstructionPairFromValue(value)), JSON.stringify(['provider.with/slash', 'model:terra/v2']))
})

test('catalog options group advertised models and retain unavailable saved pairs', () => {
  const options = sandbox.dshCustomInstructionCatalogOptions({ groups: [{ id: 'terra', name: 'GPT Terra', models: [{ id: 'gpt-terra', name: 'GPT Terra' }] }] }, [
    { provider: 'legacy', model: 'old-model' },
    { provider: 'terra', model: 'gpt-terra' },
    { provider: 'legacy', model: 'old-model' },
  ])
  assert.equal(JSON.stringify(options[0].models.map(model => [model.provider, model.model])), JSON.stringify([['terra', 'gpt-terra']]))
  assert.equal(JSON.stringify(options[1].models.map(model => [model.provider, model.model])), JSON.stringify([['legacy', 'old-model']]))
})

test('empty new rows do not create unavailable catalog entries', () => {
  const options = sandbox.dshCustomInstructionCatalogOptions({ groups: [{ id: 'p', models: [{ id: 'm' }] }] }, [{ provider: '', model: '', instructions: '' }])
  assert.equal(options.length, 1)
  assert.equal(options[0].unavailable, undefined)
})

test('catalog response rejects remote failures and accepts exact catalog value', () => {
  assert.deepEqual(sandbox.dshCustomInstructionCatalogResponse({ ok: true, value: { groups: [], failures: [] } }), { groups: [], failures: [] })
  assert.throws(() => sandbox.dshCustomInstructionCatalogResponse({ ok: false, error: { code: 'offline', message: 'retry' } }), /offline: retry/)
})

test('catalog loader ignores stale responses after a newer load', async () => {
  const pending = []
  const remote = { session: { modelCatalog: () => new Promise(resolve => pending.push(resolve)) } }
  const states = []
  const loader = sandbox.dshCustomInstructionCatalogLoader(remote, state => states.push(state))
  const first = loader.load()
  const second = loader.load()
  pending[0]({ ok: true, value: { groups: [{ id: 'old', models: [{ id: 'x' }] }], failures: [] } })
  await first
  pending[1]({ ok: true, value: { groups: [{ id: 'new', models: [{ id: 'y' }] }], failures: [] } })
  await second
  assert.equal(loader.getSnapshot().value.groups[0].id, 'new')
  assert.equal(states.at(-1).value.groups[0].id, 'new')
  loader.dispose()
})

test('registered ConfigCard select and save preserve the exact chosen pair', async () => {
  const hooks = []
  let hookIndex = 0
  let rerender
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(initial) {
      const index = hookIndex++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      return [hooks[index], value => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value; rerender() }]
    },
    useRef(initial) { const index = hookIndex++; if (!(index in hooks)) hooks[index] = { current: initial }; return hooks[index] },
    useEffect(effect, deps) {
      const index = hookIndex++
      const previous = hooks[index]
      const changed = !previous || !deps || deps.some((value, i) => value !== previous[i])
      hooks[index] = deps
      if (changed) effect()
    },
    useSyncExternalStore(_subscribe, getSnapshot) { hookIndex++; return getSnapshot() },
  }
  const form = {
    snapshot: { status: 'ready', writable: true, revision: 4, value: { modelRules: JSON.stringify([{ provider: 'legacy', model: 'old', instructions: 'keep' }]) } },
    subscribe() { return () => {} },
    getSnapshot() { return this.snapshot },
    mutate(ops, revision) { this.mutation = { ops, revision }; this.snapshot = { ...this.snapshot, revision: revision + 1, value: { modelRules: ops[0].value } }; return Promise.resolve(true) },
  }
  const remote = { session: { modelCatalog: () => Promise.resolve({ ok: true, value: { groups: [{ id: 'terra', name: 'GPT Terra', models: [{ id: 'gpt-terra', name: 'GPT Terra' }] }], failures: [] } }) } }
  const configCtx = { remote, session: {}, locale: { register() {}, bind() { return key => key } }, configForms: { get() { return form }, whileServed(_names, callback) { callback(); return () => {} } }, slots: { inject(_name, callback) { callback() }, register(options, component) { if (options.key === 'dsh-custom-instruction') configComponent = component; return () => {} } }, effect(callback, label) { if (label === 'dsh-custom-instruction model config panel') callback() }, on() { return () => {} } }
  let configComponent
  const registrationValue = registration.factory(name => name === 'react' ? React : undefined)
  registrationValue.apply(configCtx)
  assert.equal(typeof configComponent, 'function')
  let tree
  rerender = () => { hookIndex = 0; tree = configComponent({ form, remote, ctx: configCtx, t: key => key }) }
  rerender()
  await new Promise(resolve => setImmediate(resolve))
  let select = findNodes(tree, node => node.type === 'select')[0]
  assert.ok(select)
  assert.equal(select.props.value, JSON.stringify(['legacy', 'old']))
  assert.ok(findNodes(select, node => node.type === 'option' && node.props.value === select.props.value)[0], 'saved unavailable pair must remain selected in the native option list')
  findNodes(tree, node => node.type === 'textarea')[0].props.onChange({ target: { value: 'edited instruction' } })
  findNodes(tree, node => node.type === 'button' && node.children.includes('saveRules'))[0].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(form.mutation.revision, 4)
  assert.deepEqual(JSON.parse(form.mutation.ops[0].value), [{ provider: 'legacy', model: 'old', instructions: 'edited instruction' }])

  findNodes(tree, node => node.type === 'button' && node.children.includes('addRule'))[0].props.onClick()
  const selects = findNodes(tree, node => node.type === 'select')
  select = selects[1]
  const option = findNodes(select, node => node.type === 'option' && node.props.value === JSON.stringify(['terra', 'gpt-terra']))[0]
  assert.ok(option)
  select.props.onChange({ target: { value: option.props.value } })
  findNodes(tree, node => node.type === 'textarea')[1].props.onChange({ target: { value: 'terra instruction' } })
  findNodes(tree, node => node.type === 'button' && node.children.includes('saveRules'))[0].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(form.mutation.revision, 5)
  assert.deepEqual(JSON.parse(form.mutation.ops[0].value), [
    { provider: 'legacy', model: 'old', instructions: 'edited instruction' },
    { provider: 'terra', model: 'gpt-terra', instructions: 'terra instruction' },
  ])
  const duplicateSelect = findNodes(tree, node => node.type === 'select')[1]
  duplicateSelect.props.onChange({ target: { value: JSON.stringify(['legacy', 'old']) } })
  findNodes(tree, node => node.type === 'button' && node.children.includes('saveRules'))[0].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.match(findNodes(tree, node => node.props?.role === 'alert')[0].children[0], /duplicate/i)

  function findNodes(node, predicate, result = []) {
    if (Array.isArray(node)) { for (const child of node) findNodes(child, predicate, result); return result }
    if (!node || typeof node !== 'object') return result
    if (predicate(node)) result.push(node)
    for (const child of node.children || []) findNodes(child, predicate, result)
    return result
  }
})

test('model-rule CAS helper preserves full serialized draft', async () => {
  const calls = []
  const form = { mutate(ops, revision) { calls.push({ ops, revision }); return Promise.resolve(true) } }
  const serialized = JSON.stringify([{ provider: 'p', model: 'm', instructions: 'keep' }])
  assert.equal(await sandbox.dshCustomInstructionMutateModelRulesAtRevision(form, serialized, 7), true)
  assert.equal(calls[0].revision, 7)
  assert.equal(calls[0].ops[0].value, serialized)
})
