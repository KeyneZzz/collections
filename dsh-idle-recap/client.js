/**
 * dsh-idle-recap Client half.
 *
 * Two surfaces:
 *  - Recap rows at the tail of each completed Turn, attached to the turn the
 *    recap summarizes. Content comes from the plugin's Host route
 *    (`/plugins/idle-recap/recaps`), polled at a fixed cadence while the page
 *    is open; nothing is written to the session log, so rows survive page
 *    reloads via the route and disappear if the plugin is removed.
 *  - A configuration card at the `plugins.bundle.config` seat, driven by the
 *    shared `configForms` service against the Host settings namespace the
 *    plugin's Config schema serves. Volatile fields apply live (the Host
 *    re-reads them every sweep tick); no reload is involved.
 */

window.__ModuleLoader__.load({
  id: 'dsh-idle-recap',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ROUTE = '/plugins/idle-recap/recaps'
    const POLL_MS = 15_000
    const EMPTY = Object.freeze([])
    const NS = 'idleRecap'
    /** Slot card key: the Plugins page renders `plugins.bundle.config` entries by package name. */
    const PACKAGE_KEY = 'dsh-idle-recap'
    /** Host settings namespace: the Loader entry id declared in cordis.patch.yml, not the package name. */
    const SETTINGS_NS = 'idle-recap'

    /** Settings card layout: sections with short-label fields and a mechanism note each. */
    const SECTIONS = [
      {
        key: 'general',
        fields: [
          { key: 'sweepSeconds', type: 'number' },
          { key: 'debounceMinTurns', type: 'number' },
          { key: 'debounceMinNewTokens', type: 'number' },
          { key: 'llmProvider', type: 'text' },
          { key: 'llmModel', type: 'text' },
          { key: 'llmMaxOutputTokens', type: 'number' },
          { key: 'llmTimeoutSeconds', type: 'number' },
          { key: 'dataPath', type: 'text', full: true },
          { key: 'debugRoute', type: 'bool' },
        ],
      },
      {
        key: 'recap',
        fields: [
          { key: 'recapEnabled', type: 'bool' },
          { key: 'recapIdleSeconds', type: 'number' },
          { key: 'windowMaxTurns', type: 'number' },
          { key: 'entryMaxChars', type: 'number' },
          { key: 'titleEnabled', type: 'bool' },
          { key: 'titleTargetCjkChars', type: 'number' },
        ],
      },
      {
        key: 'compact',
        fields: [
          { key: 'compactEnabled', type: 'bool' },
          { key: 'compactIdleSeconds', type: 'number' },
          { key: 'compactMinContextRatio', type: 'number' },
        ],
      },
    ]

    // --- module-level per-session recap store ---------------------------------

    const store = {
      bySession: new Map(),
      listeners: new Set(),
      timer: undefined,
      failing: false,
    }

    async function refresh() {
      try {
        const response = await fetch(ROUTE, { headers: { accept: 'application/json' } })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const recaps = await response.json()
        if (recaps === null || typeof recaps !== 'object') throw new Error('invalid payload')
        const next = new Map()
        for (const [sessionId, list] of Object.entries(recaps)) {
          next.set(sessionId, Array.isArray(list) ? Object.freeze(list.slice()) : EMPTY)
        }
        store.bySession = next
        store.failing = false
        for (const listener of store.listeners) listener()
      } catch (error) {
        // Route missing (plugin removed) degrades to silence after one warning.
        if (!store.failing) {
          store.failing = true
          console.warn('[dsh-idle-recap] recap route unavailable:', String(error))
        }
      }
    }

    function startPolling() {
      if (store.timer !== undefined) return
      void refresh()
      store.timer = setInterval(() => { void refresh() }, POLL_MS)
    }

    function stopPolling() {
      if (store.timer === undefined) return
      clearInterval(store.timer)
      store.timer = undefined
    }

    // --- recap row -------------------------------------------------------------

    function RecapRow(props) {
      const snapshot = React.useSyncExternalStore(props.subscribe, props.getSnapshot)
      const recaps = snapshot.filter(entry => entry && entry.turn === props.turn.turn)
      if (recaps.length === 0) return null
      return h('div', { style: styles.stack },
        recaps.map((entry, index) => h('div', { key: `${entry.time ?? index}-${index}`, style: styles.row },
          h('span', { style: styles.mark, 'aria-hidden': true }, '✦'),
          h('div', { style: styles.body },
            h('div', { style: styles.label }, props.t('label')),
            h('div', null, entry.recap ?? ''),
          ),
        )),
      )
    }

    // --- configuration card ----------------------------------------------------

    function ConfigCard(props) {
      const { form, t } = props
      const snapshot = React.useSyncExternalStore(
        listener => form.subscribe(listener),
        () => form.getSnapshot(),
      )
      const [draft, setDraft] = React.useState({})
      const [busy, setBusy] = React.useState(undefined)

      if (snapshot.status !== 'ready') {
        return h('div', { style: styles.card },
          h('div', { style: styles.title }, t('title')),
          h('div', { style: styles.muted },
            snapshot.status === 'loading' ? t('loading') : t('unavailable')),
        )
      }

      const value = snapshot.value ?? {}
      const readOnly = snapshot.writable !== true || busy !== undefined

      async function save(field) {
        const raw = draft[field.key]
        if (raw === undefined) return
        let parsed = raw
        if (field.type === 'number') {
          parsed = Number(raw)
          if (!Number.isFinite(parsed) || parsed <= 0) return
        } else if (field.type === 'bool') {
          parsed = raw === 'true'
        }
        setBusy(field.key)
        try {
          const accepted = await form.set(field.key, parsed)
          if (accepted) {
            setDraft(d => {
              const next = { ...d }
              Reflect.deleteProperty(next, field.key)
              return next
            })
          }
        } finally {
          setBusy(undefined)
        }
      }

      function fieldRow(field) {
        const current = draft[field.key] ?? stringifyValue(value[field.key])
        const dirty = draft[field.key] !== undefined && draft[field.key] !== stringifyValue(value[field.key])
        const editor = field.type === 'bool'
          ? h('select', {
              id: `idle-recap-${field.key}`,
              style: { ...styles.input, ...(dirty ? styles.dirty : null) },
              value: current === 'true' ? 'true' : 'false',
              disabled: snapshot.writable !== true,
              onChange: event => setDraft(d => ({ ...d, [field.key]: event.target.value })),
            },
              h('option', { value: 'false' }, 'false'),
              h('option', { value: 'true' }, 'true'),
            )
          : h('input', {
              id: `idle-recap-${field.key}`,
              style: { ...styles.input, ...(dirty ? styles.dirty : null) },
              value: current,
              disabled: snapshot.writable !== true,
              onChange: event => setDraft(d => ({ ...d, [field.key]: event.target.value })),
              onKeyDown: event => { if (event.key === 'Enter' && dirty && !readOnly) void save(field) },
            })
        return h('div', { key: field.key, style: { ...styles.fieldRow, ...(field.full ? styles.fieldFull : null) } },
          h('label', { style: styles.fieldLabel, htmlFor: `idle-recap-${field.key}` }, t(`f.${field.key}`)),
          editor,
          h('button', {
            type: 'button',
            style: { ...styles.save, ...(dirty && !readOnly ? styles.saveActive : null) },
            disabled: !dirty || readOnly,
            onClick: () => { void save(field) },
          }, busy === field.key ? '…' : t('save')),
        )
      }

      const sections = SECTIONS.map(section => h('div', { key: section.key, style: styles.section },
        h('div', { style: styles.sectionTitle }, t(`sec.${section.key}`)),
        h('div', { style: styles.note }, t(`sec.${section.key}.note`)),
        h('div', { style: styles.grid },
          section.fields.map(field => fieldRow(field)),
        ),
      ))

      return h('div', { style: styles.card },
        h('div', { style: styles.title }, t('title')),
        snapshot.writable !== true ? h('div', { style: styles.muted }, t('readonly')) : null,
        sections,
      )
    }

    function stringifyValue(value) {
      return value === undefined || value === null ? '' : String(value)
    }

    const styles = {
      stack: { display: 'flex', flexDirection: 'column', gap: 6, margin: '2px 0 10px' },
      row: {
        display: 'flex', gap: 8, alignItems: 'baseline',
        padding: '8px 12px', borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 12.5, lineHeight: 1.55,
      },
      mark: { color: 'var(--dsw-alias-brand-primary)', flexShrink: 0 },
      body: { minWidth: 0 },
      label: {
        fontSize: 11, fontWeight: 600, letterSpacing: 0.3,
        textTransform: 'uppercase', opacity: 0.75, marginBottom: 2,
      },
      card: {
        margin: '0 0 12px', padding: '10px 14px', borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
      },
      title: { fontWeight: 600, marginBottom: 8 },
      muted: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, padding: '4px 0' },
      section: { marginBottom: 12 },
      sectionTitle: { fontWeight: 600, fontSize: 12.5, margin: '2px 0' },
      note: {
        color: 'var(--dsw-alias-label-secondary)', fontSize: 11.5,
        lineHeight: 1.55, margin: '0 0 8px',
      },
      grid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px 16px' },
      fieldRow: { display: 'flex', gap: 8, alignItems: 'center', minWidth: 0 },
      fieldFull: { gridColumn: '1 / -1' },
      fieldLabel: {
        flex: '0 0 116px', color: 'var(--dsw-alias-label-secondary)', fontSize: 12,
        whiteSpace: 'nowrap',
      },
      input: {
        flex: 1, minWidth: 0,
        padding: '4px 8px', borderRadius: 6, fontSize: 12.5,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
      },
      dirty: { borderColor: 'var(--dsw-alias-brand-primary)' },
      save: {
        flexShrink: 0, padding: '3px 10px', borderRadius: 6, fontSize: 12,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        cursor: 'default',
      },
      saveActive: {
        color: 'var(--dsw-alias-brand-primary)',
        borderColor: 'var(--dsw-alias-brand-primary)',
        cursor: 'pointer',
      },
    }

    const zh = {
      title: 'Idle Recap 配置',
      label: '空闲小结',
      save: '保存',
      loading: '配置加载中…',
      unavailable: '当前连接不可用(内存模式或命名空间未提供)',
      readonly: '当前连接对配置只读',
      'sec.general': '通用',
      'sec.general.note': '巡检按周期扫描空闲会话;recap 与 compact 两个门控共用去抖,两个条件为"或"关系——新增轮数达标,或新增 output token 达标,任一即放行。token 只计 assistant 输出,不计 input。辅助 LLM 留空则跟随会话路由,provider/model 须成对填写。',
      'sec.recap': 'Recap 与标题',
      'sec.recap.note': '空闲满阈值且去抖满足才生成小结。窗口取最近 N 轮,重启自动从持久日志回填;单条文本超长会截断。标题未 pin 时随小结重新生成,在会话里改过标题即视为 pin,此后不再自动改。',
      'sec.compact': 'Compaction',
      'sec.compact.note': '空闲满阈值、去抖满足、且上下文占比达下限,三者同时成立才触发。走平台压缩:压缩中的新消息自动排队,结束后继续;压缩结束两个门控自动重置基线。',
      'f.sweepSeconds': '巡检周期(秒)',
      'f.recapEnabled': '启用 recap',
      'f.recapIdleSeconds': 'recap 空闲(秒)',
      'f.titleEnabled': '生成标题',
      'f.compactIdleSeconds': '压缩空闲(秒)',
      'f.compactMinContextRatio': '压缩占比下限',
      'f.debounceMinTurns': '去抖轮数',
      'f.debounceMinNewTokens': '去抖 output token',
      'f.llmMaxOutputTokens': '输出上限',
      'f.llmTimeoutSeconds': '调用超时(秒)',
      'f.llmProvider': '辅助 provider',
      'f.llmModel': '辅助 model',
      'f.windowMaxTurns': '窗口轮数',
      'f.entryMaxChars': '单条截断(字符)',
      'f.dataPath': '数据文件路径',
      'f.debugRoute': '诊断端点',
      'f.titleTargetCjkChars': '标题长度(CJK)',
      'f.compactEnabled': '启用自动压缩',
    }
    const en = {
      title: 'Idle Recap Settings',
      label: 'Idle recap',
      save: 'Save',
      loading: 'Loading configuration…',
      unavailable: 'Unavailable (memory mode or namespace not served)',
      readonly: 'Configuration is read-only on this connection',
      'sec.general': 'General',
      'sec.general.note': 'The sweep scans idle sessions every cycle. Both gates (recap and compact) share the debounce, whose two conditions are OR-ed: enough new turns OR enough new output tokens admits a firing. The token count covers assistant output only; input is excluded. Leave the aux LLM empty to follow the session route; provider and model must be set together.',
      'sec.recap': 'Recap & title',
      'sec.recap.note': 'A recap fires after the idle threshold once the debounce is satisfied. The window covers the latest N turns and is backfilled from the durable log after restart; overlong entries are truncated. Titles regenerate with each recap unless pinned — renaming the session in the UI pins it.',
      'sec.compact': 'Compaction',
      'sec.compact.note': 'Fires only when the idle threshold, the debounce, and the context-ratio floor all hold. Compaction runs through the platform: messages sent mid-compaction queue and resume afterwards, and both gates rebase once it settles.',
      'f.sweepSeconds': 'Sweep (s)',
      'f.recapEnabled': 'Recap enabled',
      'f.recapIdleSeconds': 'Recap idle (s)',
      'f.titleEnabled': 'Title generation',
      'f.compactIdleSeconds': 'Compact idle (s)',
      'f.compactMinContextRatio': 'Compact ratio',
      'f.debounceMinTurns': 'Debounce turns',
      'f.debounceMinNewTokens': 'Debounce output tokens',
      'f.llmMaxOutputTokens': 'Max output',
      'f.llmTimeoutSeconds': 'Timeout (s)',
      'f.llmProvider': 'Aux provider',
      'f.llmModel': 'Aux model',
      'f.windowMaxTurns': 'Window turns',
      'f.entryMaxChars': 'Entry max chars',
      'f.dataPath': 'Data file path',
      'f.debugRoute': 'Debug route',
      'f.titleTargetCjkChars': 'Title length (CJK)',
      'f.compactEnabled': 'Auto compact',
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-idle-recap: dictionaries')

        ctx.effect(() => {
          startPolling()
          return () => { stopPolling() }
        }, 'dsh-idle-recap: recap poller')

        // Recap rows at each completed turn's tail.
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'dsh-idle-recap',
          locale: NS,
          inject: sessionId => ({
            sessionId,
            getSnapshot: () => store.bySession.get(sessionId) ?? EMPTY,
            subscribe: listener => {
              store.listeners.add(listener)
              return () => { store.listeners.delete(listener) }
            },
          }),
        }, RecapRow))

        // Configuration card on the bundle's own page. The card key is the
        // package name (the Plugins page matches slot entries against
        // `pkg.name`), while the configForms namespace is the Host Loader
        // entry id (`idle-recap`); the two only coincide for packages whose
        // entry id equals their name, like dsh-context. The card registers
        // only while the Host serves that namespace (absent deployments and
        // disabled entries simply show no card).
        if (ctx.configForms === undefined || typeof ctx.configForms.get !== 'function' || typeof ctx.configForms.whileServed !== 'function') return
        const form = ctx.configForms.get(SETTINGS_NS)
        ctx.effect(() => ctx.configForms.whileServed([SETTINGS_NS], () =>
          ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
            name: 'plugins.bundle.config',
            key: PACKAGE_KEY,
            locale: NS,
            inject: () => ({ form }),
          }, ConfigCard))
        ), 'dsh-idle-recap: config card')
      },
    }
  },
})
