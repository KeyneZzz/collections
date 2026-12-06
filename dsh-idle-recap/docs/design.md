# 设计决策与权衡

记录 idle-recap 关键设计的取舍过程。按「决策 → 理由 → 代价」组织，末尾附窗口设计的三次演进。

## 1. recap 不写 session log，走插件自有存储 + 本地 HTTP 路由

**决策**：recap 文本存 `idle-recap-data.json`（配置同目录），client 经 `GET /plugins/idle-recap/recaps` 读取轮询；session log 只写过已知的 `session/title` 事件。

**理由**：自定义事件类型必须带 `ignorable: true` 才能被不认识它的 reader 安全跳过，但 `Session.append()` 的信封由内部构造，**公开 API 写不进 ignorable 标记**。未知且无标记的事件会让 session 在插件卸载后拒绝加载（`validateStoredEvents`），并可能卡死未来的格式迁移（v1→v2 校验同样只放行带标记的未知事件）。

**代价**：卸载插件后 recap 历史失去展示入口（数据文件仍在）；recap 行不进会话流水，靠 15s 轮询出现。换来 session log 零污染、零兼容风险。

## 2. 标题直写 `session/title`（provider source），不用 `sessionTitle.rename()`

**理由**：`rename()` 写 `source: {kind:'user'}` 会**永久 pin** 标题，抑制之后所有自动标题生成。直写 provider source 是 latest-wins，不 pin；同时通过事件流跟踪最新标题来源，用户手动改名过（user source）则跳过自动更新。

## 3. title + recap 合并成一次 LLM 调用

一次辅助请求输出严格 JSON `{title, recap}`，两次 append 消费同一结果；辅助请求的事实（路由/用量/输入）随 recap 记录落盘，一个周期可重建。代价：JSON 解析失败时两者一起放弃（有 `fallbackSessionTitle` 兜底空间，暂未做）。

## 4. 辅助请求独立于会话上下文，不赌缓存

**决策**：独立小请求（固定小 system prompt + 有界活动窗口，无 tools），不携带会话历史。

**理由**：复用会话上下文吃缓存的前提是前缀逐字节一致（system + tools + 全部消息），复刻成本高且极脆；且独立请求的输入是**构造性有界**的（窗口 × 截断），绝对成本与大上下文 cache-read 同量级。`llm.provider/model` 可选路由正是独立性带来的需求（留空则跟随会话当前路由）。

## 5. 共用防抖规则、独立 gate 实例

recap 与 compact 各持一份 gate（基线独立、触发独立），判定逻辑同一套：距该 gate 上次触发，新增 ≥`minTurns` 轮 **或** 新增 ≥`minNewTokens` token。独立的意义：recap 触发不扣 compact 的预算，长会话挂机一次可两者都触发；同时 compact 的 gate 天然成为"无新工作不重复压缩"的去抖。

**token 计量**：取 `tokenUsage` 投影的 `uncachedInputTokens + outputTokens` 增量。它是全 log 累计值，**compaction 不会清零**；`contextPressure` 是快照，压缩后倒退，不能做增量计量。cacheRead/cacheWrite 排除（重读旧上下文不算新工作量）。已知残余偏差：provider 缓存被逐出时会记一大笔 miss，gate 提前满足，多触发一次，无害。

**warm-up 规则**：首个请求会把 system prompt + 全部工具 schema 记为 uncached input（cache miss），所以 token 条件仅在首次有 provider 上报请求后激活、基线取激活时刻。Host 重启后投影立即可读，基线干净，无启动期污染。

## 6. compact 经 agent realm 解析，根作用域注入不到

**决策**：`ctx.agentPresets.serviceFor(agent, 'compaction')` 而非 `inject: ['compaction']`。

**理由**：compaction 服务只发布在 profile 的 compaction **group**（`isolate: {compaction: true}`）里，根作用域的 compaction-basic 是 `disabled: true` 占位——根插件注入它会让入口永远 `pending (waiting for service: compaction)`。`serviceFor` 是平台提供的按 agent realm 解析服务的公开方法。前置检查 `contextPressure.projectedTokens / contextWindow ≥ minContextRatio`，adapter 未报 contextWindow 则跳过并重置 gate；`compactNow` 要求 agent idle，与空闲触发天然契合，仍需 catch `ManualCompactionError`（按 `error.name` 识别）。

## 7. 配置：Config schema + 平台设置页（v0.2 起）

tunables 全部声明在 `export const Config`（schemastery），Plugins 设置页自动投影成表单；编辑经 `configEditor` 写入 profile patch 的行 config，走正常 Loader 路径 live 应用——**入口 fiber 重载**，`apply()` 用新值重跑。活动窗口/判定状态本就从事件流重建，重载代价可接受。

历史：v0.1 用外部 JSON 文件 + `hmr.watchConfig`（保存即改值、入口不重载）。引入设置页后文件成为第二个真源，已退役；「手改文件」被标准 UI 页取代。语义性错误（llm 路由不成对、比例越界）从 fail-loud 改为 warn + 回退默认：这些值现在对用户可达，插件整体失效比一个字段回退更糟。

## 8. client 半区挂 `conversation.chat.turnTail`

turnTail 是加法位（`replaceRisk: none`），`inject(sessionId)` 面注入数据钩子，组件按 `entry.turn === props.turn.turn` 把 recap 行挂到它总结的轮尾。recap 事件不进模型上下文（本方案根本没有 recap 事件），展示纯 client 解释。

---

## 窗口设计演进（最终形态见 `window.maxTurns`）

| 版本 | 形态 | 放弃原因 |
|---|---|---|
| v1 | user/assistant/tool 条目滚动，60 条 | tool call 参数碎片噪声最大；长 turn 吃满窗口 |
| v2 | 去掉 tool call，30 条 + 钉住最新 user | 旁白仍是"最近一件事"的细节，覆盖不了一个会话的近期全貌 |
| v3（现行） | **每轮一对** `{turn, user, assistant?, interrupted?}`，`maxTurns: 15` | 见下 |

v3 的关键认知：`assistant/message` **每个 step 一条**，长 turn 是"1 条提问 + N 条旁白"。只留每轮末条（天然收束："修好了，测试全绿"）+ user，固定 2 条/轮 → 同样成本上界覆盖 ~15 轮；每轮自带意图，钉住规则结构性冗余，删除。

Corner cases：打断时有可见输出 → assistant 位收前缀并带 `interrupted: true`；打断时无输出 → 只落 user 半条（占名额，与下一轮的纠正输入连成完整叙事）；无 user 的轮（模型自动续跑）跳过；空文本 user 跳过；同轮多条输入合并后统一截断。
