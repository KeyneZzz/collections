/**
 * Config schema and settings resolution for dsh-idle-recap.
 *
 * Tunables are declared on the exported `Config` schema: the Plugins settings
 * page projects it into a form, volatile edits hot-update the resolved config
 * in place (no entry reload), and `resolveSettings` maps the flat
 * second-based row onto the internal millisecond contract consumed by the
 * sweep and gates.
 */

import { isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import z from '@deepseek-ai/schemastery'

export const PLUGIN_ID = 'idle-recap'

/** Internal defaults, carried in milliseconds; the schema exposes seconds. */
export const DEFAULT_CONFIG = Object.freeze({
  sweepMs: 15_000,
  recap: Object.freeze({ idleMs: 180_000 }),
  compact: Object.freeze({ idleMs: 900_000, minContextRatio: 0.2 }),
  debounce: Object.freeze({ minTurns: 3, minNewTokens: 5_000 }),
  llm: Object.freeze({
    maxOutputTokens: 512,
    timeoutMs: 60_000,
    provider: '',
    model: '',
  }),
  window: Object.freeze({ maxTurns: 15, entryMaxChars: 400 }),
  title: Object.freeze({ targetCjkChars: 10 }),
})

/** Deployment-facing Config schema; the Plugins settings page projects it.
 *
 * Every field is `.volatile()`: the settings form renders only volatile
 * fields, and their edits hot-update the resolved config in place (no entry
 * reload), so the plugin must read values through {@link live} at use time.
 */
export const Config = z.object({
  sweepSeconds: z.number().default(15).description('巡检周期(秒)').volatile(),
  recapEnabled: z.boolean().default(true).description('启用空闲 recap').volatile(),
  recapIdleSeconds: z.number().default(180).description('recap 空闲阈值(秒)').volatile(),
  compactEnabled: z.boolean().default(true).description('启用空闲自动压缩').volatile(),
  compactIdleSeconds: z.number().default(900).description('压缩空闲阈值(秒)').volatile(),
  compactMinContextRatio: z.number().default(0.2).description('压缩占比下限(0-1]').volatile(),
  debounceMinTurns: z.number().default(3).description('去抖新增轮数(recap/compact 共用)').volatile(),
  debounceMinNewTokens: z.number().default(5_000).description('去抖新增 output token(input 不计)').volatile(),
  llmMaxOutputTokens: z.number().default(512).description('辅助调用输出上限').volatile(),
  llmTimeoutSeconds: z.number().default(60).description('辅助调用超时(秒)').volatile(),
  llmProvider: z.string().default('').description('辅助调用 provider,留空跟随会话路由').volatile(),
  llmModel: z.string().default('').description('辅助调用 model,须与 provider 成对').volatile(),
  windowMaxTurns: z.number().default(15).description('小结窗口最近轮数').volatile(),
  entryMaxChars: z.number().default(400).description('窗口单条文本截断(字符)').volatile(),
  dataPath: z.string().default('~/.dsh/idle-recap-data.json').description('recap 数据文件路径').volatile(),
  debugRoute: z.boolean().default(false).description('开放 /debug 只读诊断端点').volatile(),
  titleEnabled: z.boolean().default(true).description('recap 时生成会话标题').volatile(),
  titleTargetCjkChars: z.number().default(10).description('标题目标长度(CJK 字符)').volatile(),
})

/** Read through a volatile config reference; plain values pass unchanged. */
export function live(value) {
  return typeof value === 'object' && value !== null && typeof value.get === 'function' ? value.get() : value
}

/** Expand `~` and resolve one configured relative path against the profile root. */
export function expandPath(raw) {
  const base = String(raw ?? '').trim()
  if (base === '') return join(homedir(), '.dsh', 'idle-recap-data.json')
  const expanded = base.startsWith('~') ? join(homedir(), base.slice(1)) : base
  if (isAbsolute(expanded)) return expanded
  const root = process.env.DSH_PROFILE_DIR || process.env.HOME || process.cwd()
  return resolve(root, expanded)
}

/**
 * Map the schema-resolved flat row config onto the internal nested settings.
 * Semantic bounds the schema cannot express (paired llm route, ratio
 * interval) degrade to the default with a warning instead of failing
 * activation: the settings page makes these values user-reachable, and a
 * dead plugin serves nobody.
 */
export function resolveSettings(config, warn) {
  const raw = {
    sweepSeconds: live(config.sweepSeconds),
    recapEnabled: live(config.recapEnabled),
    recapIdleSeconds: live(config.recapIdleSeconds),
    compactEnabled: live(config.compactEnabled),
    compactIdleSeconds: live(config.compactIdleSeconds),
    compactMinContextRatio: live(config.compactMinContextRatio),
    debounceMinTurns: live(config.debounceMinTurns),
    debounceMinNewTokens: live(config.debounceMinNewTokens),
    llmMaxOutputTokens: live(config.llmMaxOutputTokens),
    llmTimeoutSeconds: live(config.llmTimeoutSeconds),
    llmProvider: live(config.llmProvider),
    llmModel: live(config.llmModel),
    windowMaxTurns: live(config.windowMaxTurns),
    entryMaxChars: live(config.entryMaxChars),
    titleEnabled: live(config.titleEnabled),
    titleTargetCjkChars: live(config.titleTargetCjkChars),
    debugRoute: live(config.debugRoute),
  }
  const number = (value, fallback, name) => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
    warn(`${PLUGIN_ID}: ${name} invalid (${String(value)}), using ${String(fallback)}`)
    return fallback
  }
  const provider = String(raw.llmProvider ?? '').trim()
  const model = String(raw.llmModel ?? '').trim()
  let routeProvider = ''
  let routeModel = ''
  if (provider !== '' && model !== '') {
    routeProvider = provider
    routeModel = model
  } else if (provider !== '' || model !== '') {
    warn(`${PLUGIN_ID}: llmProvider/llmModel must be set together; following the session route instead`)
  }
  const ratio = number(raw.compactMinContextRatio, DEFAULT_CONFIG.compact.minContextRatio, 'compactMinContextRatio')
  return freezeSettings({
    // Time tunables are configured in seconds and carried internally in ms.
    sweepMs: number(raw.sweepSeconds, DEFAULT_CONFIG.sweepMs / 1000, 'sweepSeconds') * 1000,
    recap: {
      enabled: raw.recapEnabled === true,
      idleMs: number(raw.recapIdleSeconds, DEFAULT_CONFIG.recap.idleMs / 1000, 'recapIdleSeconds') * 1000,
    },
    compact: {
      enabled: raw.compactEnabled === true,
      idleMs: number(raw.compactIdleSeconds, DEFAULT_CONFIG.compact.idleMs / 1000, 'compactIdleSeconds') * 1000,
      minContextRatio: ratio > 0 && ratio <= 1 ? ratio : DEFAULT_CONFIG.compact.minContextRatio,
    },
    debounce: {
      minTurns: number(raw.debounceMinTurns, DEFAULT_CONFIG.debounce.minTurns, 'debounceMinTurns'),
      minNewTokens: number(raw.debounceMinNewTokens, DEFAULT_CONFIG.debounce.minNewTokens, 'debounceMinNewTokens'),
    },
    llm: {
      maxOutputTokens: number(raw.llmMaxOutputTokens, DEFAULT_CONFIG.llm.maxOutputTokens, 'llmMaxOutputTokens'),
      timeoutMs: number(raw.llmTimeoutSeconds, DEFAULT_CONFIG.llm.timeoutMs / 1000, 'llmTimeoutSeconds') * 1000,
      provider: routeProvider,
      model: routeModel,
    },
    window: {
      maxTurns: number(raw.windowMaxTurns, DEFAULT_CONFIG.window.maxTurns, 'windowMaxTurns'),
      entryMaxChars: number(raw.entryMaxChars, DEFAULT_CONFIG.window.entryMaxChars, 'entryMaxChars'),
    },
    title: {
      enabled: raw.titleEnabled === true,
      targetCjkChars: number(raw.titleTargetCjkChars, DEFAULT_CONFIG.title.targetCjkChars, 'titleTargetCjkChars'),
    },
    debugRoute: raw.debugRoute === true,
  })
}

export function freezeSettings(settings) {
  return Object.freeze({
    ...settings,
    recap: Object.freeze({ ...settings.recap }),
    compact: Object.freeze({ ...settings.compact }),
    debounce: Object.freeze({ ...settings.debounce }),
    llm: Object.freeze({ ...settings.llm }),
    window: Object.freeze({ ...settings.window }),
    title: Object.freeze({ ...settings.title }),
  })
}
