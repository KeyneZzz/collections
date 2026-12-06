/**
 * dsh-idle-recap Host half (composition root).
 *
 * Sweeps live root sessions for idleness and performs two gated actions:
 *  - recap: one auxiliary LLM call producing a session title update and a
 *    short recap. The title rides the known log-only `session/title` event
 *    (provider source, never pinned); the recap is stored in the plugin's own
 *    JSON file and served over a local HTTP route — the session log is never
 *    extended with plugin-private event types.
 *  - compact: `compaction.compactNow()` when context pressure exceeds the
 *    configured ratio.
 *
 * Both actions share one debounce rule (independent gate instances): an idle
 * action fires only after `minTurns` new turns OR `minNewTokens` new output
 * tokens since that gate last fired (input never counts — a cache-cold first
 * request after a restart reports the whole context as uncached input). The
 * token condition activates only once the session has at least one
 * provider-reported request, with its baseline captured at that moment, so
 * the session-bootstrap prompt never satisfies the gate by itself.
 *
 * Module map: settings.js (config schema + resolution), observe.js (window
 * fold + backfill merge), gates.js (debounce), llm-text.js (model reply
 * handling). The pure cores are exported and covered by tests/.
 */

import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { PLUGIN_ID, expandPath, live, resolveSettings } from './settings.js'
import { emptyObservationState, foldEvent, mergeBackfill, windowSeqs } from './observe.js'
import { gateSatisfied, rebaseGate } from './gates.js'
import { parseReply, systemPrompt } from './llm-text.js'

// The loader and the settings service discover this entry's tunables through
// the `Config` export on the entry module; it lives in settings.js beside the
// resolution logic and must stay re-exported here.
export { Config } from './settings.js'

export const inject = [
  'sessions',
  'agents',
  'agentPresets',
  'llm',
  'sessionProjections',
  'webServer',
  'timer',
]

const ROUTE_PREFIX = '/plugins/idle-recap'
const PROVIDER_ID = 'dsh-idle-recap'
const MAX_RECAPS_PER_SESSION = 50
/** Log-tail slice replayed into a fresh observation state; covers 15+ turns in typical sessions. */
const BACKFILL_TAIL_EVENTS = 1500

export function apply(ctx, config) {
  const cfg = config ?? {}
  // dataPath stays live: writes re-expand it, so settings-page changes apply
  // to the next persist without a reload.
  const dataPath = () => expandPath(live(cfg.dataPath))
  const warned = new Set()
  const warnOnce = message => {
    if (warned.has(message)) return
    warned.add(message)
    ctx.logger.warn(message)
  }

  const state = {
    settings: resolveSettings(cfg, warnOnce),
    disposed: false,
    sweepDisposer: undefined,
    inflight: new Set(),
    writeChain: Promise.resolve(),
    data: { version: 1, recaps: {} },
  }

  /** Retain one promise until plugin disposal so teardown can quiesce it. */
  const track = promise => {
    state.inflight.add(promise)
    void promise.then(
      () => { state.inflight.delete(promise) },
      () => { state.inflight.delete(promise) },
    )
    return promise
  }

  // --- plugin-owned recap storage -------------------------------------------

  try {
    const raw = readJsonSync(dataPath())
    if (raw !== undefined && typeof raw === 'object' && raw.recaps !== null && typeof raw.recaps === 'object') {
      state.data = raw
    }
  } catch (error) {
    ctx.logger.warn(`${PLUGIN_ID}: recap data file unreadable, starting fresh: ${String(error)}`)
  }

  function readJsonSync(path) {
    // Synchronous bootstrap read keeps first renders served without an async gate.
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
  }

  function persistData() {
    state.writeChain = state.writeChain.then(async () => {
      if (state.disposed) return
      const temporary = `${dataPath()}.tmp`
      await mkdir(dirname(dataPath()), { recursive: true })
      await writeFile(temporary, JSON.stringify(state.data, null, 2))
      await rename(temporary, dataPath())
    })
    track(state.writeChain)
    return state.writeChain
  }

  function recordRecap(sessionId, record) {
    const list = state.data.recaps[sessionId] ?? []
    list.push(record)
    while (list.length > MAX_RECAPS_PER_SESSION) list.shift()
    state.data.recaps[sessionId] = list
    void persistData()
  }

  // --- per-session observation state ----------------------------------------

  /** @type {Map<string, object>} sessionId -> observation + gate state */
  const observed = new Map()

  function stateFor(session) {
    let st = observed.get(session.id)
    if (st === undefined) {
      st = emptyObservationState()
      observed.set(session.id, st)
      startBackfill(session, st)
    }
    return st
  }

  /**
   * Seed one freshly observed session's window from the durable log tail, so
   * a recap right after a Host restart still summarizes the last turns
   * instead of only post-boot work. Only the summary window and the pinned
   * title fact are merged back: turns and gate baselines keep measuring new
   * work observed live, so stale sessions cannot unlock a recap with
   * historical activity. Requires the optional persistence service.
   */
  function startBackfill(session, st) {
    if (state.disposed) return
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined || typeof persistence.open !== 'function') return
    st.backfill = 'pending'
    const end = session.seq
    const start = Math.max(0, end - BACKFILL_TAIL_EVENTS)
    void track((async () => {
      try {
        if (end - start < 2) {
          st.backfill = 'done'
          return
        }
        const handle = await persistence.open(session.id, 'read')
        try {
          const result = await handle.read(start, end - start)
          // Replay into a throwaway state: the fold's gate and turn counters
          // belong to historical activity and must not arm the gates.
          const temp = emptyObservationState()
          for (const event of result.events) foldEvent(temp, event, state.settings)
          mergeBackfill(st, temp, state.settings.window.maxTurns)
          st.backfill = 'done'
        } finally {
          await handle.close()
        }
      } catch (error) {
        st.backfill = 'failed'
        ctx.logger.warn(`${PLUGIN_ID}: window backfill for session "${session.id}" failed: ${String(error)}`)
      }
    })())
  }

  ctx.on('session/disposed', session => {
    observed.delete(session.id)
  })

  const listenerStats = { hits: 0, lastHitAt: undefined, lastType: undefined }

  ctx.on('session/event', (session, event) => {
    listenerStats.hits += 1
    listenerStats.lastHitAt = Date.now()
    listenerStats.lastType = event.type
    const st = stateFor(session)
    foldEvent(st, event, state.settings)
    // A compaction (manual command, platform-auto, or this plugin) meters its
    // summary into the session's cumulative tokenUsage without any human
    // turn, and manual compactions bypass this plugin's own rebase. The
    // compaction/end bracket is the boundary: re-arm both gates at the
    // post-compaction position so the compaction's own tokens cannot open a
    // recap and a freshly compacted session is not compacted again. Backfill
    // replay skips this — its throwaway gate state is discarded.
    if (event.type === 'compaction/end') {
      const usage = tokenUsageOf(session)
      rebaseGate(st.gateRecap, st, usage)
      rebaseGate(st.gateCompact, st, usage)
    }
  })

  // --- gate accounting -------------------------------------------------------

  /**
   * Cumulative usage readings and whether any request was reported. `newWork`
   * (uncached input + output) stays the debug-facing total; the debounce gates
   * only consume `output`, because uncached input spikes on cache-cold first
   * requests after a restart and would masquerade as new work.
   */
  function tokenUsageOf(session) {
    const usage = ctx.sessionProjections.stateOf(session, 'tokenUsage')
    if (usage === undefined) return undefined
    // 0.2.x nests cumulative counts under `totals`; accept the flat 0.1.x shape too.
    const totals = usage.totals ?? usage
    const total = totals.uncachedInputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
    return {
      hasRequest: total > 0,
      newWork: totals.uncachedInputTokens + totals.outputTokens,
      output: totals.outputTokens,
    }
  }

  // --- actions ---------------------------------------------------------------

  function isRootSession(session) {
    return session.header?.parentSession === undefined
  }

  function agentFor(session) {
    return ctx.agents.get(session.id)
  }

  function contextPressureRatio(session) {
    const pressure = ctx.sessionProjections.stateOf(session, 'contextPressure')
    if (pressure === undefined || !pressure.contextWindow) return undefined
    const tokens = pressure.projectedTokens ?? pressure.pressureTokens
    if (tokens === undefined) return undefined
    return tokens / pressure.contextWindow
  }

  /** Explicit LLM route override, or the exact route durably recorded for the session. */
  function resolveRoute(session) {
    const override = state.settings.llm
    if (override.provider !== '' && override.model !== '') {
      return { provider: override.provider, model: override.model }
    }
    const header = session.requestHeader()?.config
    if (header !== undefined && header.provider?.length > 0 && header.model?.length > 0) {
      return { provider: header.provider, model: header.model }
    }
    return undefined
  }

  /** One auxiliary streaming LLM call returning the full text output. */
  async function callLlm(session, route, userText, signal, askTitle) {
    const deadline = Date.now() + state.settings.llm.timeoutMs
    const options = Object.freeze({
      provider: route.provider,
      model: route.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
      system: systemPrompt(state.settings.title.targetCjkChars, askTitle),
      maxTokens: state.settings.llm.maxOutputTokens,
      sessionId: session.id,
      purpose: PLUGIN_ID,
      signal,
    })
    let text = ''
    let finish
    for await (const chunk of ctx.llm.stream(options)) {
      signal.throwIfAborted()
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
      if (Date.now() > deadline) throw new Error(`${PLUGIN_ID}: recap LLM call exceeded timeoutMs`)
    }
    if (finish !== undefined && finish.kind !== 'stop') {
      throw new Error(`${PLUGIN_ID}: recap LLM call finished with "${finish.kind}"`)
    }
    return text
  }
  /**
   * Append the latest-wins provider-sourced title unless the user pinned one.
   * Session format invariant: `messageSeqs` is empty exactly when the source
   * is a user rename — a provider title must reference the human messages it
   * summarizes, or the whole log fails to load.
   */
  function appendTitle(session, title, route, messageSeqs) {
    session.append('session/title', {
      title,
      messageSeqs,
      source: {
        kind: 'provider',
        provider: PROVIDER_ID,
        model: { provider: route.provider, model: route.model },
      },
    })
  }

  async function runRecap(session, st) {
    st.recapBusy = true
    const controller = new AbortController()
    try {
      if (st.window.length === 0) return
      const route = resolveRoute(session)
      if (route === undefined) {
        ctx.logger.warn(`${PLUGIN_ID}: session "${session.id}" has no routed model yet; skipping recap`)
        return
      }
      const askTitle = !st.titlePinned && state.settings.title.enabled
      const reply = await callLlm(session, route, JSON.stringify(st.window.map(({ seqs, ...entry }) => entry)), controller.signal, askTitle)
      const { recap, title } = parseReply(reply)
      const titleSeqs = windowSeqs(st)
      if (title !== '' && !st.titlePinned && state.settings.title.enabled) {
        if (titleSeqs.length > 0) appendTitle(session, title, route, titleSeqs)
        else ctx.logger.warn(`${PLUGIN_ID}: session "${session.id}" window has no human message seqs; skipping title`)
      }
      if (recap !== '') {
        recordRecap(session.id, {
          turn: st.lastTurnNumber ?? 0,
          time: Date.now(),
          recap,
          ...(title === '' ? {} : { title }),
          route: { provider: route.provider, model: route.model },
        })
        ctx.logger.info(`${PLUGIN_ID}: recorded recap for session "${session.id}" (turn ${st.lastTurnNumber ?? 0})`)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        ctx.logger.warn(`${PLUGIN_ID}: recap for session "${session.id}" failed: ${String(error)}`)
      }
    } finally {
      controller.abort(new Error(`${PLUGIN_ID}: recap settled`))
      rebaseGate(st.gateRecap, st, tokenUsageOf(session))
      st.recapBusy = false
    }
  }

  async function runCompact(session, st) {
    st.compactBusy = true
    const controller = new AbortController()
    try {
      const agent = agentFor(session)
      // The compaction service publishes only inside the per-profile compaction
      // group, so it is resolved through the agent's realm instead of injection.
      const compaction = ctx.agentPresets.serviceFor(agent, 'compaction')
      if (compaction === undefined) {
        ctx.logger.warn(`${PLUGIN_ID}: compaction service unavailable in the agent realm; skipping`)
        return
      }
      const result = await compaction.compactNow(agent, controller.signal)
      if (result !== null) {
        ctx.logger.info(`${PLUGIN_ID}: compacted session "${session.id}" `
          + `(${result.shadowedSeqs.length} items, ~${result.shadowedTokenCount} tokens)`)
      }
    } catch (error) {
      if (!controller.signal.aborted && error?.name !== 'ManualCompactionError') {
        ctx.logger.warn(`${PLUGIN_ID}: compaction for session "${session.id}" failed: ${String(error)}`)
      }
    } finally {
      controller.abort(new Error(`${PLUGIN_ID}: compaction settled`))
      const usage = tokenUsageOf(session)
      rebaseGate(st.gateRecap, st, usage)
      rebaseGate(st.gateCompact, st, usage)
      st.compactBusy = false
    }
  }

  function sweep() {
    if (state.disposed) return
    state.sweepTicks = (state.sweepTicks ?? 0) + 1
    state.lastSweepAt = Date.now()
    // Volatile settings hot-update in place; re-read them every tick so
    // settings-page edits apply without a reload.
    state.settings = resolveSettings(cfg, warnOnce)
    if (state.sweepMs !== state.settings.sweepMs) restartSweep()
    const now = Date.now()
    for (const session of ctx.sessions.list()) {
      if (!isRootSession(session)) continue
      const agent = agentFor(session)
      if (agent === undefined || agent.status !== 'idle') continue
      const st = stateFor(session)
      if (st.openApprovals > 0 || st.recapBusy || st.compactBusy) continue
      const idleMs = now - st.lastActivity
      const usage = tokenUsageOf(session)
      if (state.settings.recap.enabled
        && idleMs >= state.settings.recap.idleMs
        && gateSatisfied(st.gateRecap, st, state.settings, usage)) {
        void track(runRecap(session, st))
        continue
      }
      if (state.settings.compact.enabled
        && idleMs >= state.settings.compact.idleMs
        && gateSatisfied(st.gateCompact, st, state.settings, usage)) {
        const ratio = contextPressureRatio(session)
        if (ratio !== undefined && ratio >= state.settings.compact.minContextRatio) {
          void track(runCompact(session, st))
        } else {
          // Context never crossed the ratio since the last compact: re-arm so
          // this idle stretch does not retry the read every sweep.
          rebaseGate(st.gateCompact, st, usage)
        }
      }
    }
  }

  function restartSweep() {
    state.sweepDisposer?.()
    state.sweepMs = state.settings.sweepMs
    state.sweepDisposer = ctx.timer.interval(sweep, state.settings.sweepMs)
  }

  // --- HTTP route for the client half ---------------------------------------

  function respond(res, status, body) {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.end(JSON.stringify(body))
  }

  /** Read-only sweep-decision snapshot for one session (diagnostics; no message content). */
  function debugSession(session, now) {
    const st = observed.get(session.id)
    const agent = agentFor(session)
    const usage = tokenUsageOf(session)
    return {
      id: session.id,
      root: isRootSession(session),
      agentStatus: agent?.status,
      observed: st !== undefined,
      lastActivityAgeMs: st === undefined ? null : (st.lastActivity === undefined ? null : now - st.lastActivity),
      turns: st?.turns ?? 0,
      windowLen: st?.window.length ?? 0,
      lastTurnNumber: st?.lastTurnNumber,
      openApprovals: st?.openApprovals ?? 0,
      titlePinned: st?.titlePinned ?? false,
      recapBusy: st?.recapBusy ?? false,
      compactBusy: st?.compactBusy ?? false,
      gateRecap: st?.gateRecap,
      gateCompact: st?.gateCompact,
      tokenUsage: usage,
      tokenUsageRaw: ctx.sessionProjections.stateOf(session, 'tokenUsage') ?? null,
      pressureRatio: contextPressureRatio(session),
      windowChars: (st?.window ?? []).reduce((sum, e) => sum + e.user.length + (e.assistant?.length ?? 0), 0),
      windowSizes: (st?.window ?? []).map(e => ({ turn: e.turn, userChars: e.user.length, assistantChars: e.assistant?.length ?? 0 })),
      backfill: st?.backfill ?? 'off',
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (req.method === 'GET' && url.pathname === `${ROUTE_PREFIX}/recaps`) {
        respond(res, 200, state.data.recaps)
        return
      }
      if (req.method === 'GET' && url.pathname === `${ROUTE_PREFIX}/debug` && state.settings.debugRoute === true) {
        const now = Date.now()
        const sessions = ctx.sessions.list()
        respond(res, 200, {
          now,
          sweepMs: state.sweepMs,
          sweepTicks: state.sweepTicks ?? 0,
          lastSweepAgeMs: state.lastSweepAt === undefined ? null : now - state.lastSweepAt,
          listenerHits: listenerStats.hits,
          lastListenerHitAgeMs: listenerStats.lastHitAt === undefined ? null : now - listenerStats.lastHitAt,
          lastListenerEventType: listenerStats.lastType,
          observedCount: observed.size,
          settings: state.settings,
          sessionCount: sessions.length,
          sessions: sessions.map(session => debugSession(session, now)),
        })
        return
      }
      respond(res, 404, { error: 'not found' })
    },
  }), `${PLUGIN_ID} route`)

  // --- lifecycle -------------------------------------------------------------

  // effect(execute) runs execute at activation; its return value is the
  // teardown disposer. Writing the teardown body directly (the v0.1 form) set
  // state.disposed at boot and silently disabled every sweep tick.
  ctx.effect(() => () => {
    state.disposed = true
    state.sweepDisposer?.()
    return Promise.allSettled([
      state.writeChain.catch(() => {}),
      ...[...state.inflight],
    ])
  }, `${PLUGIN_ID} lifecycle`)

  restartSweep()
}

