# DSH 底座接口用法笔记

修改本插件时用得到的平台接口路径与坑。全部核实自 deepseek-harness checkout `5badb15009`（接口为 pre-stable，升级后按同路径复核）。源码引用均相对该仓库根。

## Session 事件与日志

- **`session.append()` 写不进 `ignorable` 标记**：信封内部构造，opts 只有 `surfaceOp`/`sourceEventSeqs`。未知事件类型不带标记 → 存储读取直接拒载（`packages/session/session-persistence/src/storage-contract.ts` 的 `validateStoredEvents`），格式迁移同样拒绝。插件要落自定义信息性事件，这条目前走不通，本插件因此选择旁路存储。
- **同步历史读取禁用**：`snapshotEvents()` / `eventAt()` / `ownEvents()` 标记 `@deprecated`，新代码禁止调用（lint 拦截）。正确姿势：监听 `ctx.on('session/event', (session, event) => …)` 维护增量状态，或读投影。设计笔记：`.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md`。
- **事件轮归属**：`turn/end` 之后追加的事件不归属任何 turn（location index 清空 currentTurn）；事件 `data` 里带显式 `turn`（安全整数）可强制归因——`packages/client/ui-conversation/src/client/conversation/location-index.ts` 的 `payloadCoordinates`。client 的 chat 节点按此归因。
- **turn 内事件形态**：`user/message`（真人判据 `data.source.kind === 'user'`，合成注入是别的 kind）、`assistant/message` **每个 step 一条**（旁白就在这里；打断时带 `interrupted: true` 的已交付前缀，无可见输出则没有该事件）、`tool/call`（arguments 是原始 JSON 字符串）、`turn/end`（带 reason）。空文本 user 消息需要自行过滤（标题服务同样过滤）。

## 标题

- 服务 `ctx.sessionTitle`（`packages/session/session-title/src/index.ts`）。`rename()` 会以 user source **pin** 标题并抑制后续自动生成。
- 不 pin 的写法：直接 `session.append('session/title', { title, messageSeqs: [], source: { kind: 'provider', provider, model: { provider, model } } })`——latest-wins，client 侧标题自动跟随（title 投影）。
- LLM 辅助调用的参考实现：`packages/session/session-title-llm/src/index.ts` 的 `generateSessionTitleWithLlm`（请求落盘、deadline、finish reason 处理的范本）。

## LLM 辅助调用

- `ctx.llm.stream(options)`（`packages/llm/llm/src`）：`GenerateOptions = { provider, model, messages, system, maxTokens, sessionId?, purpose?, signal }`。messages 可用 `RequestUserInput`（`{role:'user', content:[{type:'text',text}]}`，**无需 id/source**）；不带 `tools` 字段即 tool-less 请求（模型无法回工具调用）。
- `StreamChunk` 联合：收集 `text-delta` 拼正文、`finish` 查 `reason.kind`（`stop` 之外都是异常）、`usage` 拿用量（`packages/llm/llm/src/types.ts`）。
- 超时用 `@deepseek-ai/dsh-timeout` 的 `deadline(signal, ms, code)`。

## Compaction（作用域坑）

- 服务只在 profile 组合的 compaction **group** 里发布（`cordis:group` + `isolate: {compaction: true}`；根作用域的 `compaction-basic` 行是 `disabled: true` 占位）。**根插件 `inject: ['compaction']` 会永远 pending**（诊断：`pending (waiting for service: compaction)`），`ctx.get('compaction')` 也拿不到。
- 正确路径：`ctx.agentPresets.serviceFor(agent, 'compaction')` —— 按 agent realm 解析服务，返回 `undefined` 表示不可用。
- `compactNow(agent, signal, sourceCommandId?)`：**要求 agent idle**（否则 `ManualCompactionError`，按 `error.name` 识别，`error.code` ∈ busy/cancelled/changed/summary/commit/persistence）；低于自动阈值也压缩（`/compact` 命令同路径）。契约见 `packages/compaction/compaction/src/index.ts`。

## 计量与投影

- `ctx.sessionProjections.stateOf(session, key)`：`tokenUsage`（全 log 累计：uncachedInput/output/cacheRead/cacheWrite，**compaction 不清零**，适合做增量基线）；`contextPressure`（`{pressureTokens, projectedTokens, contextWindow}`，last-wins 快照，压缩后会倒退，只做占比显示/阈值）；`title`（最新标题字符串）。定义在 `packages/llm/token-meter/src/projection.ts`。
- `contextWindow` 来自 adapter 声明，可能缺席——做阈值判断必须判空。

## 运行时服务与状态

- `ctx.sessions.list()` 只含活跃 session；`ctx.agents.get(sessionId)?.status` ∈ `'idle' | 'running'`；root 会话判据 `session.header.parentSession === undefined`；`session.requestHeader()` 返回最近一次请求头（辅助调用跟随路由的来源）。
- 挂起提问检测：计数 `approval/asked` / `approval/decided` 事件差。
- 可选服务一律 `ctx.get(name)`（如 `hmr`），不要放进 `inject`（拓扑敏感，`ctx.<name>` 代理仅限声明注入）。

## 配置：settings 服务与热载

- **平台配置页**：插件 `export const Config = <schemastery schema>` 后，settings 服务（`packages/settings/settings`，"Config-schema projection and form edits over Cordis profile patches"）把 schema 投影成表单。**0.1.7-rc.1 的 client 不消费 `autoGenerate`，没有自动生成的配置页**——必须在 client 半区自挂 `plugins.bundle.config` 卡片（dsh-context 的做法）：`ctx.configForms.get(NS)` 拿 `ConfigForm`，`whileServed([NS], register)` 门控（Host 未提供该命名空间时卡片不挂，而不是挂了显示不可用）；插件页渲染卡片用 `renderSlot("plugins.bundle.config", { view: "page" }, { entryKey: pkg.name })` 匹配。编辑经 `configEditor`（`packages/boot/config-editor`）写 profile patch 并走 Loader 正常路径应用。冲突检测：`SettingsConflictError`（revision 不匹配）。plain-JS 插件可用：把 `@deepseek-ai/schemastery` 加进 bundle dependencies 并在仓库内 `pnpm install`（link 依赖的 deps 从包自身 node_modules 解析；版本对齐 dsh 内置，当前 3.18.4）。schema 支持 `.default()` 与 `.description()`（表单文案）。
- **settings 命名空间 = Loader entry id，不是包名**：`describe()` 返回 `ns: entry.options.id`（settings 服务源码），即 cordis.patch.yml insert 的 `id` 字段。本插件 insert id 是 `idle-recap`（包名 `dsh-idle-recap`），客户端 `configForms.get('dsh-idle-recap')` 只会拿到 `unavailable` 快照（契约原文："namespace not exposed to this client or the connection keeps preferences process-local"，`dsh-client-ui-settings` 的 `config-form-types.d.ts`）。卡片 slot `key` 与 form namespace 是**两个独立的值**：key 必须等于包名（页面按它分组渲染），form 查 entry id——dsh-context 两者相等，纯属它的 entry id 恰好取了包名。entry 未激活（`fiber.state !== 2`）、无 Config、无可 volatile 字段时 describe 跳过该条目。
- **表单只渲染 `.volatile()` 字段**（settings 服务的 `volatileForm` 过滤，未标记的字段完全不出现）。volatile 编辑经 schemastery 的 volatile 适配**原地热更**（入口不重载），字段在解析后的 config 里是 Volatile 引用（cosmokit `volatile.ts`：只有 `get()`，**无订阅接口**，runtime 经 `updateVolatile` 原地换内容）——插件必须在使用点拉取，或按 tick 重算设置视图；`sweepMs` 这类"周期本身"的值要在变化时重启自己的 interval。非 volatile 字段只能靠入口重载生效，页面改不了它们。
- **`ctx.effect(execute)` 在激活时立即执行 execute，返回值才是 disposer**（cordis `Fiber.effect` 源码：`task = this._execute(runner)`）。把 teardown 逻辑直接写成 execute 体（v0.1 的 lifecycle 写法 `ctx.effect(async () => { state.disposed = true; ... })`）等于**启动即执行**——本插件因此 `state.disposed` 自 boot 起为 true，sweep 每个 tick 首行短路，插件从未真正工作过（早期被 timer inject 崩溃掩盖）。正确形态：`ctx.effect(() => () => { /* teardown */ })`。
- **`tokenUsage` 投影状态 0.2.x 是嵌套结构**：`stateOf(session,'tokenUsage')` 返回 `{ totals: {uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens}, last: {turn, step, buckets} }`（`dsh-token-meter/lib/types/projection.d.ts` 的 `TokenUsageProjection` 与实际运行时一致）；读平铺字段得到 undefined（求和 NaN、`hasRequest` 恒 false、JSON 序列化成 `null`），token 门控静默失效。诊断手法：把原始投影对象透传到只读 debug 路由，`JSON.stringify` 直接暴露真实键名。
- **读历史日志**：可选服务 `sessionPersistence`（`ctx.get()`，`dsh-session-persistence` 契约）：`await persistence.open(sessionId, 'read')` → `handle.read(offset?, length?)` → `{ eventState, events }`，用完 `await handle.close()`。`session.seq`（同步 getter）= 下一个 seq = 日志长度，可据此取尾部切片（open + 首次 read 会把整段历史装进 handle 的 prepared prefix，切片只限制回放量）。本插件用它做窗口回填：回放进 throwaway 状态后只合并 window 与 titlePinned，门控基线保持只计实时新工作。
- **compaction 与 token 门控的相互作用**：compaction 的总结调用带 `sessionId` + `purpose: 'compaction'`，usage 记入会话 `tokenUsage` totals（该投影跨压缩累计）——`newWork` 会在无人工工作的情况下跳涨，武装过的 token 门控会被 compact 自己的 token 顶开；手动 `/compact` 又不经过本插件的 runCompact，门控基线全部滞留。正路：监听 `compaction/end`（真实日志事件，手动/平台自动/自家三种 compact 来源都会发）对两个门控同时 rebase（幂等）；自家 runCompact 的 finally 也 rebase 双门控兜底。回填回放不 rebase（throwaway 门控本被丢弃）。另核过：压缩 checkpoint `user/message` 的 source.kind 是 `compact-checkpoint`（≠'user'），窗口折叠会正确过滤；`contextPressure` 压缩后自然回落。
- **压缩与并发 turn 的排队是平台保证，插件不要再造队列**（`packages/core/agent-loop/src/agent.ts` 的 `runMaintenance`/`wakeDriver`）：compact 走 `agent.runMaintenance`，入口非 idle 直接 throw（"already has active work"），所以压缩只从 idle 进入；运行中 agent phase = `maintenance`，此时到达的消息 wake 被 **latch**（"cannot deliver the wake: latch it for replay at convergence"），不开新 turn；maintenance 的 finally 在收敛时 replay latched wake，排队消息在 `compaction/end` 之后才开始。压缩范围在入口一次性选定（`stability: 'selected-span'`），中途追加的 seq 在范围外不会被误 shadow。对本插件的两条推论：`compaction/end` 的 gate rebase 天然发生在排队 turn 开始之前，基线正确；`foldEvent` 对**所有**事件更新 `lastActivity`，所以 debug 里压缩期间 lastActivityAgeMs 变小只是 `compaction/start` 自己的时间戳，不是用户消息撞进来了。另一侧：agent 忙时 `compactNow` 抛 busy（`ManualCompactionError`，按 `error.name` 识别、runCompact 已静默），sweep 也只挑 `agent.status === 'idle'`，双保险。UI 侧注：自动压缩进行中前端无任何显示（client 的 `compactionDefinition` 在 checkpoint 落地前 buildViewNode 返回 null；"正在压缩…" locale 只有手动命令卡在用）——要可见性只能平台侧补 client 节点，或插件侧走 `/status` 轮询 + turnTail 提示，均未做。
- **`uncached input` 在重启后首轮请求会爆表，不能当工作量信号**（2026-10-20 racknerd 会话实测）：Host 重启后 provider 端 prompt cache 全部失效，该会话第一个请求把整段上下文按未命中 input 上报（`assistant/message` 的 `usage.inputTokens` = 131,877 且**无 `cacheReadTokens` 字段**；后续请求才有 cacheRead 拆分，且那时 `inputTokens` 语义变为「未命中部分」——同一字段两种口径，以 `inputTokens - (cacheReadTokens ?? 0)` 归一）。`newWork = uncached input + output` 因此单轮跳了 135,441，token 去抖（100k）被一条消息顶开。结论：门控的 token 条件只计 **output 增量**（`gate.baselineOutput`），input 不计；`newWork` 保留在 debug 只作参考。另注意 usage 归一后 debug 的 `last.buckets` 与自算值可能有出入，以 totals 为准。
- **`session/title` 的格式不变量：`messageSeqs` 为空 ⟺ `source.kind === "user"`**（dsh-session-format 在加载时强制）。provider 来源的标题**必须**引用它所总结的、严格更早的人类 `user/message` 事件 seq（去重、类型与 source 均须匹配）；空数组 + provider 来源会让**整个 session 日志被拒载**（本插件 2026-10-17 实际写坏过一次会话，靠手工修日志恢复，备份在 /tmp/fix-2d0c56e3/）。写法：窗口条目收集人类消息的 `event.seq`，append 时取并集；seqs 为空就跳过标题只记 recap，绝不写非法形状。教训：任何写进 session log 的事件形状，都要对照当前格式的加载校验再落笔——append 成功不代表日志还能加载。
- **0.2.x session 事件的 `user/message` 数据没有 `turn` 字段**（`UserMessage = MessageBase + role`，只有 `{id, content, source}`；`turn` 只在 `assistant/message`、`developer/message`、`turn/start|end` 的 data 里）。按 `event.data.turn` 归并轮次的消费方拿到 `undefined`，turn/end 换号时整轮丢弃。正路：监听 `turn/start` 维护当前轮号，user 消息缺 turn 时用它兜底；`source.kind === 'user'` 仍标识真人输入（GUI prompt 路径写 `{kind: 'user', rpcId, ...}`，agent.inject 等合成注入用其他 kind）。
- **诊断基建**：`GET /plugins/idle-recap/debug` 只读快照（sweepTicks、listenerHits、每会话门控基线/idle 时长/raw usage），把"sweep 没跑 / 监听器没挂 / 门控没开"三层假设一次 curl 分清。注意探针本身的观测窗口：轮询跑在一次长 bash 工具调用里时，期间本来就没有 session 事件，lastAge 单调增长不代表监听器失效。
- `ctx.hmr.watchConfig(absolutePath, refresh)`（`packages/boot/hmr/src/watch-config.ts`）：精确路径监听（父目录可不存在）、refresh 串行化、refresh 抛错只 warn——保存即改值、入口不重载。本插件 v0.1 用过，v0.2 起改走 Config schema，留作以后需要"文件即真源"时的路径。
- **代码改动是「重启才加载」**：运行中 loader 按入口身份缓存模块记录，换文件名/重装都绕不开；hmr 模块热重载只覆盖已激活且在监听根内的模块。`pending (waiting for service: X)` 诊断 = inject 的服务在当前作用域不存在。

## Host 插件与路由

- 函数插件形态：`export const inject = [...]` + `export function apply(ctx, config)`，注册一律 `ctx.effect` / `ctx.on`。参考 `references/host-plugin.md`（dsh-agent-preset skill）。
- `ctx.webServer.register({ kind: 'prefix', path, handler(req, res) })`（`packages/host/webserver/src/index.ts`）。**`/plugins` 前缀已被 client-modules 占用**（client bundle 资源路由），插件自定义路由要么错开段（本插件 `/plugins/idle-recap`，无同名 bundle 即无冲突），要么换前缀；未匹配的 `/plugins/*` 落在认证 fallback 之后，而已注册路由在它**之前**命中——即自定义路由不经过认证（本插件已知边界）。

## Client 半区（UI 插件）

- 入口：`window.__ModuleLoader__.load({ id: <包名>, factory(require) { return { inject: ['slots','locale'], apply(ctx) {} } } })`；React 从 `require('react')` 拿。`package.json` 的 `dsh.client.inject` 列需要先加载的 bundle 包（本插件：ui-chat / ui-conversation / client-locale）。
- 挂 turnTail：`ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({ name, id, locale: NS, inject: sessionId => ({…}) }, Component))`。组件 props：`props.turn.turn`（TurnLocation）、`props.seq`、注入面的字段、`t`（locale）。完整例子：`packages/client/ui-plan/src/client/index.ts`；props 契约：`packages/client/ui-chat/src/client/contract/slots.ts` 的 `TurnTailOwnerProps`。
- 文案：`ctx.locale.register(NS, { zh: {...}, en: {...})`，slot 注册带 `locale: NS`。主题只用 `--dsw-alias-*` token（Theme inspect provider 可列全量）。
- 事件到聊天节点的映射扩展点是 `ctx.uiConversation.events.register(definition)`（`match` 支持按事件类型的表），配合 `snapshot.nodes.turnDataSource(turn, kind)` 取数——本插件没用它（无 recap 事件），但需要"事件→节点"时这是正路。
- **入口的 `Config` schema 必须从入口模块 re-export**:settings 服务/配置页按入口模块的 `Config` 导出发现 tunables(volatile 表单、configForms 命名空间都依赖它)。2026-10-20 拆分 host.js 时把 schema 移进 settings.js 忘了 re-export,插件功能全部正常(sweep/路由/recap),唯独配置页凭空消失——`apply(ctx, config)` 的 config 来自 patch 注入,不依赖 schema,所以运行时无任何报错。排查手法:路由活着 + 日志干净 + 配置卡不注册 ⇒ 查入口导出。
