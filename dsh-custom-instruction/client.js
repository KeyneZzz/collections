function dshCustomInstructionMutateModelRulesAtRevision(form, serializedRules, expectedRevision) {
  if (!Number.isSafeInteger(expectedRevision)) return Promise.resolve(false)
  return form.mutate([
    { op: 'set', path: ['modelRules'], value: serializedRules },
  ], expectedRevision)
}

function dshCustomInstructionPairValue(provider, model) {
  return provider && model ? JSON.stringify([provider, model]) : ''
}

function dshCustomInstructionPairFromValue(value) {
  try {
    const pair = JSON.parse(value)
    return Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string' ? pair : ['', '']
  } catch { return ['', ''] }
}

function dshCustomInstructionCatalogResponse(response) {
  if (!response || response.ok !== true || !response.value) {
    const error = response?.error
    throw new Error(error ? `${error.code ?? 'catalog'}: ${error.message ?? String(error)}` : 'model catalog unavailable')
  }
  return response.value
}

function dshCustomInstructionCatalogLoader(remote, publish) {
  let generation = 0
  let disposed = false
  let state = { status: 'idle', value: null, error: null, partial: false }
  const update = next => { state = next; if (!disposed) publish(state) }
  return {
    getSnapshot() { return state },
    async load(clear = false) {
      if (disposed) return
      const mine = ++generation
      update({ status: 'loading', value: clear ? null : state.value, error: null, partial: false })
      try {
        const value = dshCustomInstructionCatalogResponse(await remote.session.modelCatalog())
        if (disposed || mine !== generation) return
        update({ status: 'ready', value, error: null, partial: Array.isArray(value.failures) && value.failures.length > 0 })
      } catch (reason) {
        if (!disposed && mine === generation) update({ ...state, status: 'error', error: String(reason.message ?? reason) })
      }
    },
    invalidate(clear = false) { return this.load(clear) },
    dispose() { disposed = true; generation += 1 },
  }
}

function dshCustomInstructionCatalogOptions(catalog, savedPairs) {
  const options = []
  const known = new Set()
  for (const group of Array.isArray(catalog?.groups) ? catalog.groups : []) {
    const models = []
    for (const model of Array.isArray(group.models) ? group.models : []) {
      if (typeof group.id !== 'string' || typeof model?.id !== 'string') continue
      const key = dshCustomInstructionPairValue(group.id, model.id)
      known.add(key)
      models.push({ provider: group.id, model: model.id, label: model.name || model.id, description: model.description || '', badge: model.badge || '' })
    }
    if (models.length) options.push({ id: group.id, name: group.name || group.id, models })
  }
  const unavailable = []
  for (const pair of savedPairs || []) {
    const key = dshCustomInstructionPairValue(pair.provider, pair.model)
    if (pair.provider && pair.model && !known.has(key) && !unavailable.some(item => item.provider === pair.provider && item.model === pair.model)) unavailable.push({ provider: pair.provider, model: pair.model, label: `${pair.provider} / ${pair.model}` })
  }
  if (unavailable.length) options.push({ id: '__unavailable__', name: 'Saved but currently unavailable', models: unavailable, unavailable: true })
  return options
}

// Exposed for the classic-script test harness; the UI uses the same pure helpers.
if (typeof globalThis !== 'undefined') {
  globalThis.dshCustomInstructionPairValue = dshCustomInstructionPairValue
  globalThis.dshCustomInstructionPairFromValue = dshCustomInstructionPairFromValue
  globalThis.dshCustomInstructionCatalogResponse = dshCustomInstructionCatalogResponse
  globalThis.dshCustomInstructionCatalogLoader = dshCustomInstructionCatalogLoader
  globalThis.dshCustomInstructionCatalogOptions = dshCustomInstructionCatalogOptions
}

window.__ModuleLoader__.load({
  id: 'dsh-custom-instruction',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dshCustomInstruction'
    const PACKAGE_KEY = 'dsh-custom-instruction'
    const SETTINGS_NS = 'custom-instruction'
    const ROUTE = '/plugins/dsh-custom-instruction/session/'
    const LIMIT = 16_000
    const MAX_RULES = 64

    const zh = {
      'meta.title': '自定义指令',
      'meta.description': '按会话和当前模型注入可持久恢复的自定义指令。',
      header: '指令',
      editSessionTitle: '会话自定义指令',
      editSessionHelp: '只对当前 session ID 生效，不会继承到 fork 或 subagent。保存后在下一模型步骤生效；不会唤醒空闲会话。',
      instructionLabel: '指令内容',
      save: '保存',
      clear: '清空',
      cancel: '取消',
      loading: '正在读取…',
      error: '操作失败',
      saved: '已保存；等待下一模型步骤注入',
      effective: '当前可见上下文中已生效',
      pending: '已保存；尚未注入当前可见上下文',
      conflict: '内容已被其他窗口修改，请重新读取后再编辑。',
      tooLong: `内容不能超过 ${LIMIT} 个字符。`,
      rulesTitle: '模型专属指令',
      rulesHelp: '按 provider + model 精确匹配。旧内容不会被改写；修改会追加替代说明，删除会追加撤销说明。只在下一次匹配模型的步骤生效。',
      addRule: '添加模型规则',
      provider: 'Provider',
      model: 'Model',
      selectModel: '选择模型',
      catalogLoading: '正在读取模型目录…',
      catalogFailed: '无法读取模型目录。',
      catalogRetry: '重试',
      catalogPartial: '部分提供方暂时不可用；已保存的模型规则仍可编辑或删除。',
      unavailable: '当前不可用',
      unavailableGroup: '已保存但当前不可用',
      noModels: '当前没有公布可用模型。',
      configureModels: '请先在 DSH Models 中配置模型。',
      instructions: '模型专属指令内容',
      remove: '删除',
      saveRules: '保存模型规则',
      ruleSaved: '已保存；下次使用对应模型时生效。',
      readonly: '当前配置不可写',
      loadingConfig: '配置加载中…',
      invalidRules: '配置格式无效，请修正或重新载入。',
      duplicate: 'Provider + model 不能重复。',
      incomplete: '每条规则都需要 provider、model 和指令内容。',
      reload: '重新载入',
      note: '会话指令优先于模型指令。模型切换提示由 DSH 提供。旧指令可能仍留在 compact 摘要中，模型仍需遵循明确的版本撤销提示。',
    }
    const en = {
      'meta.title': 'Custom instructions',
      'meta.description': 'Inject durable instructions scoped to a session or the selected model.',
      header: 'Instructions',
      editSessionTitle: 'Session custom instructions',
      editSessionHelp: 'Applies only to this session ID and is not inherited by forks or subagents. Saves apply before the next model step and do not wake an idle session.',
      instructionLabel: 'Instruction text',
      save: 'Save', clear: 'Clear', cancel: 'Cancel', loading: 'Loading…', error: 'Operation failed',
      saved: 'Saved; waiting for the next model step', effective: 'Effective in the visible context', pending: 'Saved; not yet in the visible context',
      conflict: 'Another window changed this instruction. Reload before editing.', tooLong: `Instructions cannot exceed ${LIMIT} characters.`,
      rulesTitle: 'Model-specific instructions',
      rulesHelp: 'Matches exact provider + model. Old context is preserved; edits append supersession notices and deletions append revocation notices. Changes apply on the next step using the matching model.',
      addRule: 'Add model rule', provider: 'Provider', model: 'Model',
      selectModel: 'Select a model', catalogLoading: 'Loading model catalog…',
      catalogFailed: 'The model catalog could not be loaded.', catalogRetry: 'Retry',
      catalogPartial: 'Some providers are temporarily unavailable; saved model rules remain editable or removable.',
      unavailable: 'Currently unavailable', unavailableGroup: 'Saved but currently unavailable',
      noModels: 'No models are currently advertised.', configureModels: 'Configure models in DSH Models first.',
      instructions: 'Model-specific instruction text', remove: 'Remove',
      saveRules: 'Save model rules', ruleSaved: 'Saved; takes effect the next time the matching model is used.', readonly: 'Configuration is read-only',
      loadingConfig: 'Loading configuration…', invalidRules: 'Invalid configuration; fix it or reload.', duplicate: 'Provider + model pairs must be unique.', incomplete: 'Each rule needs a provider, model, and instruction text.', reload: 'Reload',
      note: 'Session instructions take precedence over model instructions. DSH supplies model-switch notices. Old text can remain in compact summaries, where revocation instructions may not fully erase its influence.',
    }

    function api(sessionId, method, body) {
      return fetch(ROUTE + encodeURIComponent(sessionId), {
        method,
        credentials: 'same-origin',
        headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }).then(async response => {
        const payload = await response.json().catch(() => ({}))
        if (!response.ok) {
          const error = new Error(payload.error ?? `HTTP ${response.status}`)
          error.status = response.status
          error.payload = payload
          throw error
        }
        return payload
      })
    }

    function SessionEditor({ sessionId, t, onClose }) {
      const [open, setOpen] = React.useState(false)
      const [draft, setDraft] = React.useState('')
      const [revision, setRevision] = React.useState(0)
      const [status, setStatus] = React.useState('loading')
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [popoverFallback, setPopoverFallback] = React.useState(false)
      const popoverRef = React.useRef(null)

      React.useEffect(() => {
        const node = popoverRef.current
        if (!node) return
        if (!open) {
          try { if (node.matches(':popover-open')) node.hidePopover() } catch {}
          return
        }
        try {
          if (typeof node.showPopover !== 'function') throw new Error('popover unsupported')
          if (!node.matches(':popover-open')) node.showPopover()
          setPopoverFallback(false)
        } catch { setPopoverFallback(true) }
      }, [open])

      React.useEffect(() => {
        if (!open) return
        let live = true
        setStatus('loading')
        setError('')
        api(sessionId, 'GET').then(value => {
          if (!live) return
          setDraft(value.instruction ?? '')
          setRevision(value.revision ?? 0)
          setStatus(value.status ?? 'pending')
        }).catch(reason => {
          if (live) { setStatus('error'); setError(String(reason.message ?? reason)) }
        })
        return () => { live = false }
      }, [open, sessionId])

      async function reload() {
        setBusy(true)
        setError('')
        try {
          const value = await api(sessionId, 'GET')
          setDraft(value.instruction ?? '')
          setRevision(value.revision ?? 0)
          setStatus(value.status ?? 'pending')
        } catch (reason) { setError(`${t('error')}: ${String(reason.message ?? reason)}`) }
        finally { setBusy(false) }
      }

      async function save(nextText) {
        if (nextText.length > LIMIT) { setError(t('tooLong')); return }
        setBusy(true)
        setError('')
        try {
          const value = await api(sessionId, 'PUT', { instruction: nextText, expectedRevision: revision })
          setDraft(value.instruction)
          setRevision(value.revision)
          setStatus(value.status)
        } catch (reason) {
          setError(reason.status === 409 ? t('conflict') : `${t('error')}: ${String(reason.message ?? reason)}`)
        } finally { setBusy(false) }
      }

      const trigger = h('button', {
        type: 'button',
        className: 'dci-header-button',
        onClick: () => { setOpen(true); onClose?.() },
        'aria-label': t('header'),
        title: t('header'),
      }, t('header'))

      return h(React.Fragment, null,
        trigger,
        h('div', {
          ref: popoverRef,
          popover: 'manual',
          className: `dci-popover${popoverFallback && open ? ' dci-fallback-open' : ''}`,
          onKeyDown: event => { if (event.key === 'Escape') setOpen(false) },
        }, open ? h('div', { className: 'dci-backdrop', onMouseDown: event => { if (event.target === event.currentTarget) setOpen(false) } },
          h('section', { className: 'dci-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dci-session-title' },
            h('header', { className: 'dci-dialog-header' },
              h('h2', { id: 'dci-session-title' }, t('editSessionTitle')),
              h('button', { type: 'button', onClick: () => setOpen(false), 'aria-label': t('cancel') }, '×'),
            ),
            h('p', { className: 'dci-muted' }, t('editSessionHelp')),
            status === 'loading' ? h('p', { role: 'status' }, t('loading')) : null,
            status === 'effective' ? h('p', { className: 'dci-status' }, t('effective')) : status === 'pending' ? h('p', { className: 'dci-status' }, t('pending')) : null,
            h('label', { className: 'dci-label', htmlFor: 'dci-session-text' }, t('instructionLabel')),
            h('textarea', {
              id: 'dci-session-text',
              className: 'dci-textarea',
              value: draft,
              maxLength: LIMIT,
              disabled: busy || status === 'loading' || status === 'error',
              onChange: event => setDraft(event.target.value),
            }),
            h('div', { className: 'dci-row' }, h('span', { className: 'dci-muted' }, `${draft.length}/${LIMIT}`)),
            error ? h('div', { role: 'alert', className: 'dci-error' }, error, error === t('conflict') ? h('button', { type: 'button', className: 'dci-button', disabled: busy, onClick: () => void reload() }, t('reload')) : null) : null,
            h('footer', { className: 'dci-dialog-footer' },
              h('button', { type: 'button', className: 'dci-button', disabled: busy || status === 'loading', onClick: () => setOpen(false) }, t('cancel')),
              h('button', { type: 'button', className: 'dci-button', disabled: busy || status === 'loading' || !draft.trim(), onClick: () => void save('') }, t('clear')),
              h('button', { type: 'button', className: 'dci-button dci-primary', disabled: busy || status === 'loading', onClick: () => void save(draft) }, busy ? '…' : t('save')),
            ),
          ),
        ) : null),
      )
    }

    function parseRules(raw) {
      try {
        const value = JSON.parse(typeof raw === 'string' ? raw : '[]')
        if (!Array.isArray(value) || value.length > MAX_RULES) return null
        return value.map(rule => ({
          provider: typeof rule?.provider === 'string' ? rule.provider : '',
          model: typeof rule?.model === 'string' ? rule.model : '',
          instructions: typeof rule?.instructions === 'string' ? rule.instructions : '',
        }))
      } catch { return null }
    }

    function ConfigCard({ form, remote, ctx, t }) {
      const snapshot = React.useSyncExternalStore(listener => form.subscribe(listener), () => form.getSnapshot())
      const [draft, setDraft] = React.useState(null)
      const [catalog, setCatalog] = React.useState({ status: 'loading', value: null, error: null, partial: false })
      const [connectionBlocked, setConnectionBlocked] = React.useState(false)
      const resetSnapshot = React.useRef(null)
      const connectionGeneration = React.useRef(0)
      const catalogLoader = React.useRef(null)
      const catalogValue = catalog.value
      const savedPairs = draft ?? parseRules(snapshot.value?.modelRules ?? '[]') ?? []
      const catalogOptions = dshCustomInstructionCatalogOptions(catalogValue, savedPairs)

      React.useEffect(() => {
        const loader = dshCustomInstructionCatalogLoader(remote, setCatalog)
        catalogLoader.current = loader
        void loader.load()
        const disposers = []
        const refresh = () => { void loader.invalidate(false) }
        for (const event of ['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated', 'credentials/record-updated', 'credentials/reference-updated']) {
          if (typeof remote?.$on === 'function') disposers.push(remote.$on(event, refresh))
        }
        const connectionDispose = ctx?.on?.('connection/reset', () => {
          connectionGeneration.current += 1
          setDirty(false)
          setDraft(null)
          setDraftRevision(undefined)
          setError(t('conflict'))
          resetSnapshot.current = form.getSnapshot()
          setConnectionBlocked(true)
          void loader.invalidate(true)
        })
        if (typeof connectionDispose === 'function') disposers.push(connectionDispose)
        return () => { loader.dispose(); catalogLoader.current = null; for (const dispose of disposers) if (typeof dispose === 'function') dispose() }
      }, [remote, ctx])
      const [draftRevision, setDraftRevision] = React.useState(undefined)
      const [dirty, setDirty] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [status, setStatus] = React.useState('')
      const [error, setError] = React.useState('')
      const loaded = snapshot.status === 'ready'
      const currentRules = loaded ? parseRules(snapshot.value?.modelRules ?? '[]') : null

      React.useEffect(() => {
        if (connectionBlocked && snapshot !== resetSnapshot.current && snapshot.status === 'ready') {
          setConnectionBlocked(false)
          setError('')
        }
      }, [snapshot, connectionBlocked])

      React.useEffect(() => {
        if (!dirty && currentRules) {
          setDraft(currentRules)
          setDraftRevision(snapshot.revision)
        }
      }, [snapshot.revision, loaded, dirty])

      if (!loaded) return h('section', { className: 'dci-config-card' }, h('h2', null, t('rulesTitle')), h('p', null, snapshot.status === 'loading' ? t('loadingConfig') : t('invalidRules')))
      if (!currentRules && !dirty) return h('section', { className: 'dci-config-card' }, h('h2', null, t('rulesTitle')), h('p', { role: 'alert' }, t('invalidRules')), h('button', { type: 'button', disabled: snapshot.writable !== true, onClick: () => { beginEdit(); setDraft([]) } }, t('clear')))
      const rules = draft ?? currentRules ?? []
      const writable = snapshot.writable === true && !busy

      function beginEdit() {
        if (!dirty) setDraftRevision(snapshot.revision)
        setDirty(true)
        setStatus('')
      }
      function update(index, field, value) {
        beginEdit()
        setDraft(rows => (rows ?? currentRules ?? []).map((row, i) => i === index ? { ...row, [field]: value } : row))
      }
      function reloadRules() {
        setDraft(currentRules)
        setDraftRevision(snapshot.revision)
        setDirty(false)
        setConnectionBlocked(false)
        setError('')
        setStatus('')
      }
      async function saveRules() {
        setError('')
        if (connectionBlocked) { setError(t('conflict')); return }
        const normalized = rules.map(rule => ({ provider: rule.provider.trim(), model: rule.model.trim(), instructions: rule.instructions.trim() }))
        if (normalized.some(rule => !rule.provider || !rule.model || !rule.instructions)) { setError(t('incomplete')); return }
        const keys = new Set()
        for (const rule of normalized) {
          const key = `${rule.provider}\0${rule.model}`
          if (keys.has(key)) { setError(t('duplicate')); return }
          keys.add(key)
        }
        if (normalized.length > MAX_RULES || normalized.some(rule => rule.instructions.length > LIMIT)) { setError(t('tooLong')); return }
        setBusy(true)
        const saveGeneration = connectionGeneration.current
        try {
          const expectedRevision = draftRevision
          const accepted = await dshCustomInstructionMutateModelRulesAtRevision(form, JSON.stringify(normalized), expectedRevision)
          if (saveGeneration !== connectionGeneration.current) return
          if (!accepted) { setError(t('conflict')); return }
          const freshRevision = form.getSnapshot().revision
          setDirty(false)
          setDraft(normalized)
          setDraftRevision(freshRevision)
          setStatus(t('ruleSaved'))
        } catch (reason) {
          if (saveGeneration === connectionGeneration.current) setError(`${t('error')}: ${String(reason.message ?? reason)}`)
        } finally {
          if (saveGeneration === connectionGeneration.current) setBusy(false)
        }
      }

      function pairValue(rule) { return dshCustomInstructionPairValue(rule.provider, rule.model) }
      function modelChooser(index, rule) {
        return h('div', { className: 'dci-model-picker' },
          catalog.status === 'loading' ? h('p', { className: 'dci-muted', role: 'status' }, t('catalogLoading')) : null,
          catalog.status === 'error' ? h('div', { className: 'dci-error', role: 'alert' }, t('catalogFailed'), h('button', { type: 'button', className: 'dci-button', disabled: !writable, onClick: () => { void catalogLoader.current?.invalidate(false) } }, t('catalogRetry'))) : null,
          catalog.partial ? h('div', { className: 'dci-muted' }, t('catalogPartial'), h('button', { type: 'button', className: 'dci-button', disabled: !writable, onClick: () => { void catalogLoader.current?.invalidate(false) } }, t('catalogRetry'))) : null,
          catalog.status === 'ready' && catalogOptions.length === 0 ? h('p', { className: 'dci-muted' }, t('noModels'), ' ', t('configureModels')) : null,
          h('label', { className: 'dci-label' }, t('selectModel'), h('select', { className: 'dci-input', value: pairValue(rule), disabled: !writable, onChange: event => { const [provider, model] = dshCustomInstructionPairFromValue(event.target.value); update(index, 'provider', provider); update(index, 'model', model) } },
            h('option', { value: '' }, catalogOptions.length ? t('selectModel') : t('configureModels')),
            catalogOptions.map(group => h('optgroup', { key: group.id, label: group.unavailable ? t('unavailableGroup') : group.name }, group.models.map(item => h('option', { key: dshCustomInstructionPairValue(item.provider, item.model), value: dshCustomInstructionPairValue(item.provider, item.model) }, `${item.label} (${item.provider} / ${item.model})${group.unavailable ? ` — ${t('unavailable')}` : ''}`)))),
          )),
        )
      }

      return h('section', { className: 'dci-config-card' },
        h('h2', null, t('rulesTitle')),
        h('p', { className: 'dci-muted' }, t('rulesHelp')),
        h('p', { className: 'dci-muted' }, t('note')),
        snapshot.writable !== true ? h('p', { className: 'dci-error' }, t('readonly')) : null,
        rules.map((rule, index) => h('fieldset', { className: 'dci-rule', key: index },
          h('legend', null, `${t('model')} ${index + 1}`),
          modelChooser(index, rule),
          rule.provider && rule.model && catalogOptions.some(group => group.unavailable && group.models.some(item => item.provider === rule.provider && item.model === rule.model))
            ? h('p', { className: 'dci-muted' }, `${t('unavailable')}: ${rule.provider} / ${rule.model}`) : null,
          h('label', { className: 'dci-label' }, t('instructions'), h('textarea', { className: 'dci-textarea dci-rule-text', maxLength: LIMIT, value: rule.instructions, disabled: !writable, onChange: event => update(index, 'instructions', event.target.value) })),
          h('button', { type: 'button', className: 'dci-button', disabled: !writable, onClick: () => { beginEdit(); setDraft(rows => (rows ?? currentRules ?? []).filter((_, i) => i !== index)) } }, t('remove')),
        )),
        h('div', { className: 'dci-row' },
          h('button', { type: 'button', className: 'dci-button', disabled: !writable || rules.length >= MAX_RULES, onClick: () => { beginEdit(); setDraft(rows => [...(rows ?? currentRules ?? []), { provider: '', model: '', instructions: '' }]) } }, t('addRule')),
          h('button', { type: 'button', className: 'dci-button dci-primary', disabled: !writable || !dirty, onClick: () => void saveRules() }, busy ? '…' : t('saveRules')),
        ),
        error ? h('div', { role: 'alert', className: 'dci-error' }, error, error === t('conflict') ? h('button', { type: 'button', className: 'dci-button', onClick: reloadRules }, t('reload')) : null) : null,
        status ? h('p', { role: 'status', className: 'dci-status' }, status) : null,
      )
    }

    function SessionAction(props) {
      return h(SessionEditor, { sessionId: props.sessionId, t: props.t })
    }

    const styles = `
      .dci-header-button,.dci-button { font: inherit; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 7px 11px; cursor: pointer; }
      .dci-header-button:hover,.dci-button:hover { background: var(--dsw-alias-bg-layer-2); }
      .dci-button:disabled { opacity: .5; cursor: not-allowed; }
      .dci-primary { color: var(--dsw-alias-on-brand-primary, white); background: var(--dsw-alias-brand-primary); }
      .dci-popover { border: 0; padding: 0; background: transparent; color: var(--dsw-alias-label-primary); max-width: none; max-height: none; overflow: visible; }
      .dci-popover:popover-open,.dci-popover.dci-fallback-open { position: fixed; inset: 0; margin: 0; width: 100vw; height: 100dvh; }
      .dci-popover.dci-fallback-open { display: block; }
      .dci-backdrop { width: 100%; height: 100%; display: grid; place-items: center; padding: 20px; box-sizing: border-box; background: color-mix(in srgb, var(--dsw-alias-bg-canvas, #000) 38%, transparent); }
      .dci-dialog,.dci-config-card { box-sizing: border-box; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 14px; box-shadow: 0 18px 60px #0004; padding: 20px; }
      .dci-dialog { width: min(700px, 100%); max-height: min(88dvh, 900px); overflow: auto; }
      .dci-dialog-header,.dci-dialog-footer,.dci-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
      .dci-dialog-header h2,.dci-config-card h2 { margin: 0 0 12px; font-size: 18px; }
      .dci-label { display: flex; flex-direction: column; gap: 6px; margin: 12px 0; color: var(--dsw-alias-label-secondary); font-size: 13px; }
      .dci-model-picker { margin-top: 4px; }
       .dci-textarea,.dci-input { box-sizing: border-box; width: 100%; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 10px 12px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-canvas); font: inherit; }
      .dci-textarea { min-height: 240px; resize: vertical; line-height: 1.5; }
      .dci-rule-text { min-height: 150px; }
      .dci-muted { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.5; }
      .dci-status { color: var(--dsw-alias-brand-primary); font-size: 13px; }
      .dci-error { color: var(--dsw-alias-label-danger, #b42318); font-size: 13px; }
      .dci-dialog-footer { justify-content: flex-end; margin-top: 14px; }
      .dci-config-card { margin: 12px; box-shadow: none; }
      .dci-rule { min-width: 0; margin: 14px 0; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; }
      .dci-grid { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: 12px; }
      @media(max-width: 640px) { .dci-grid { grid-template-columns: 1fr; } }
    `

    return {
      inject: ['slots', 'locale', 'configForms', 'remote', 'remote.session'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-custom-instruction locale')
        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.dshCustomInstruction = 'true'
          style.textContent = styles
          document.head.append(style)
          return () => style.remove()
        }, 'dsh-custom-instruction styles')

        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'dsh-custom-instruction',
          order: 15,
          locale: NS,
          inject: sessionId => ({ sessionId }),
        }, SessionAction))

        if (!ctx.configForms || typeof ctx.configForms.get !== 'function' || typeof ctx.configForms.whileServed !== 'function') return
        const form = ctx.configForms.get(SETTINGS_NS)
        if (!ctx.remote?.session?.modelCatalog) return
        ctx.effect(() => ctx.configForms.whileServed([SETTINGS_NS], () =>
          ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
            name: 'plugins.bundle.config',
            key: PACKAGE_KEY,
            locale: NS,
            inject: () => ({ form, remote: ctx.remote, ctx }),
          }, ConfigCard))
        ), 'dsh-custom-instruction model config panel')
      },
    }
  },
})
