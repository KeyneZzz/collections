# dsh-idle-recap

空闲时打理 DSH 会话的个人插件：标题更新 + 工作小结（recap）+ 空闲压缩，全部阈值 JSON 可配、存盘热生效。

## 功能

1. **空闲 recap**（默认空闲 3 分钟）：一次辅助 LLM 调用同时产出
   - 会话标题更新：写入已知的 `session/title` 事件（provider source，latest-wins，不会 pin 标题，用户手动改名过则跳过）
   - 工作小结：挂在它总结的那个 turn 的尾部（`conversation.chat.turnTail`），模型上下文零污染，session log 不写入任何插件私有事件类型
2. **空闲压缩**（默认空闲 15 分钟）：上下文占比 ≥ 阈值（默认 20%）时调用 `compaction.compactNow()`，agent 忙碌或压缩锁被占时自动跳过
3. **共用防抖，独立 gate**：recap / compact 各有一个 gate，触发后需满足「新增 ≥3 个 turn 或新增 ≥5k（uncached input + output）token」之一才允许再次触发。token 条件在该 session 首次有 provider 上报的请求后才激活（基线取激活时刻的累计值），因此首个请求把 system prompt + 工具 schema 记为 uncached input 的问题不会污染判定

## 配置

配置在 **DSH 设置 → 插件 → dsh-idle-recap** 页面修改,保存写入 profile patch;volatile 字段即时生效(下一 sweep tick 读取),入口不重载、gate 基线不重建。配置值持久在 profile 的 patch 文件里,随插件安装保持。

设置页分三节:**通用**(巡检、去抖、辅助 LLM、数据文件、诊断端点)、**Recap 与标题**、**Compaction**,每节附关键机制说明。时长字段一律以**秒**为单位(内部仍按毫秒运行)。

| 字段 | 默认 | 说明 |
|---|---|---|
| `sweepSeconds` | 15 | 空闲扫描周期(秒) |
| `debounceMinTurns` | 3 | 去抖:gate 放行需要的新增轮数(recap/compact 共用) |
| `debounceMinNewTokens` | 5000 | 去抖:gate 放行需要的新增 **output token**(与轮数为**或**关系)。只计 assistant 输出、不计 input——重启后缓存冷启动会把整段上下文按未命中 input 上报,计入会把「上下文大」误判成「新工作多」(2026-10-20 racknerd 会话实测:重启后首轮 +131,877 uncached input,单轮破 100k 阈值) |
| `llmMaxOutputTokens` / `llmTimeoutSeconds` | 512 / 60 | 辅助 LLM 调用限制 |
| `llmProvider` / `llmModel` | 跟随会话路由 | 设置页通过 DSH 主会话模型目录选择固定 provider/model，或显式选择「跟随会话」清空两项。新模型须先在 DSH Models 配置；不再接受手动 ID。目录中已不可用的旧路由仍显示原始 ID，不会自动清除。旧的不成对值保留显示，需用户明确选择跟随会话或固定模型后替换。模型对以单次 revision-fenced 原子写入保存。 |
| `dataPath` | ~/.dsh/idle-recap-data.json | recap 数据文件路径 |
| `debugRoute` | false | 开放 `GET /plugins/idle-recap/debug` 只读诊断端点(改后 ≤1 个 sweep 周期生效) |
| `recapEnabled` | true | 空闲 recap 总开关;关掉则完全不生成 |
| `recapIdleSeconds` | 180 | recap 空闲阈值(秒) |
| `windowMaxTurns` | 15 | 参与总结的最近轮数上限。每轮收「真人输入 + 该轮最后一条助手答复」,无答复轮只收输入、打断轮带 interrupted 标记;不含思考与工具调用/输出 |
| `entryMaxChars` | 400 | 窗口单条文本截断长度(字符) |
| `titleEnabled` | true | recap 是否生成标题(已 pin 时本就不生成) |
| `titleTargetCjkChars` | 10 | 标题目标长度(CJK 字符;英文按一半计词),对齐官方 session-title 的 5 词/10 字目标;标题另有 80 字节硬上限(对齐官方 `maxTitleBytes`) |
| `compactEnabled` | true | 空闲自动压缩总开关 |
| `compactIdleSeconds` | 900 | 压缩空闲阈值(秒) |
| `compactMinContextRatio` | 0.2 | 压缩触发的上下文占比下限(0-1] |

## 数据与边界

- recap 文本存放在 `dataPath` 指向的 JSON 文件（每 session 最多 50 条），Client 通过 `GET /plugins/idle-recap/recaps` 读取并每 15s 轮询
- `GET /plugins/idle-recap/debug` 为只读诊断端点（默认**关闭**，`debugRoute` 配置打开；sweep 决策链快照：会话计数、agent 状态、门控基线、token 用量、窗口体量），不含消息内容；与 `/recaps` 同样在认证 fallback 之前命中
- **窗口回填**：会话首次被观察时从持久日志尾部回放最近约 1500 个事件，把历史轮对合并进总结窗口（上限仍为 `windowMaxTurns`）——重启后立刻能总结最近工作；回填只影响窗口与 pinned 标题事实，**门控与 token 基线仍只度量重启后观察到的新工作**，旧会话不会因历史活动误触发
- **pinned 标题**：用户手动改过会话标题后（实时或历史日志中的 user 来源标题事件），辅助调用只要求返回 recap，不再生成 title
- 只处理 root 会话（跳过 subagent）；agent 运行中、有挂起的 approval、或正在执行动作时不动
- Host 重启后 gate 以当前值重新为基线（首轮按重启后观察到的新工作计）
- 空闲以「session 无新事件 + agent idle」为准；在输入框打字不产生事件，不视为活动
- 卸载插件：session log 完全干净（只写过合法的 `session/title`），会话照常加载；仅 recap 历史随数据文件失去展示入口

## 安装

本目录通过 profile `node_modules` 里的**目录符号链接**安装(`node_modules/dsh-idle-recap → 本目录`),仓库即安装目录。加载以重启为界:**改动需 `pm2 restart dsh-web` 生效**(配置页改值不需要,见「配置」);新增/删除源文件在重启后自动被 loader 看到,无需任何链接或复制步骤。

## 测试

`npm test`（`node --test tests/`，零依赖）。覆盖纯逻辑层：settings 解析（秒→毫秒、非法回退、路由配对）、窗口折叠（turn 归并、seq 收集、截断、上限淘汰）、回填合并（liveFloor / live 优先 / cap）、门控（轮数与 output-token 两路去抖、冷启动回归用例）。host.js 里被测函数均已导出——改折叠或门控逻辑时先跑测试。

## 文档

- [docs/design.md](./docs/design.md) — 设计决策与权衡（recap 旁路存储、gate/防抖计量、窗口演进等）
- [docs/platform-notes.md](./docs/platform-notes.md) — DSH 底座接口用法路径与坑（供后续修改参考，标注了核实的 harness commit）
