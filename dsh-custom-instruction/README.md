# dsh-custom-instruction

DSH 插件，在每个模型步骤前注入会话专属与模型专属指令。注入消息保存在 session log，可按当前可见 surface 去重；被 compact 遮蔽后会在后续合适的步骤重新注入。

## 功能

- 会话 header 的“指令”入口编辑精确 session ID 对应的指令。
- 插件自己的配置卡维护最多 64 条模型规则，按 provider + model 精确匹配。
- 每条规则使用一个按 provider 分组的模型选择器；模型目录来自当前 DSH 实例与主会话选择器同源的 `remote.session.modelCatalog()`。模型 ID 不能手动输入，需先在 DSH Models 中配置。
- 模型目录加载中、失败、重试和部分 provider 失败均有状态提示；目录更新或 reconnect 后会重新读取，旧请求不会覆盖较新的结果。
- 已保存但暂时不在目录中的 provider/model 会保留为“当前不可用”选项，可继续编辑指令、替换或删除；原样保存不会被阻止。
- 会话指令优先于模型指令。模型指令写明适用模型，并要求其他模型忽略该段。
- 改写旧配置时保留历史消息并追加替代提示；删除时追加明确撤销提示。
- 不自动唤醒空闲 Agent；保存后在下一次可进入的模型步骤前生效。
- fork/subagent 不读取父 session 配置；fork 历史内复制过来的旧指令会收到仅作用于子 session 的撤销提示。
- Host 请求使用 `connection.admit()` 做 Host/Origin 与凭据检查，并只接受 DSH `owner` principal。DSH 的 RemoteAccess 契约允许 owner 访问所有 session；其他 principal 被拒绝。API 只接受当前内存中存在的 session，因此不会为任意 ID 创建配置。
- 会话配置持久化在 `storageDomain` per-record JSON backend；模型规则由 DSH 配置编辑器持久化，避免插件自行改写 profile patch。
- 配置更新带 revision CAS；不同窗口使用旧 revision 保存会收到冲突。

## 模型配置

配置卡位于 DSH 插件页的 `plugins.bundle.config` 面板中。每条规则包含：

```json
{
  "provider": "provider-id",
  "model": "model-id",
  "instructions": "模型专属要求"
}
```

配置底层存储为 JSON 字符串，以便插件面板提供可编辑的规则列表和多行输入。provider/model 对必须唯一。

## 恢复与限制

插件只使用 `agent/pre-step` 和当前可见 session surface。它不会重写历史，不会维护脱离 session log 的“已注入”真相。compact 替换某条注入消息后，下一次合适的 `pre-step` 会重新注入当前配置。

如果 compact 在 `agent/request` 阶段或请求重试期间遮蔽了之前已存在的指令，DSH 不会重新运行 `pre-step`，因此这一请求或重试可能暂时缺少指令。新指令若正由同一次 `pre-step` 加入，则 DSH 在请求准备 compact 后才提交本步骤用户消息，通常不会被该次切模 compact 覆盖。

父 session 的注入消息在 fork 时会随历史复制。插件会在子 session 追加撤销提示，但如果摘要本身已吸收旧内容，文字提示无法确保模型完全遗忘摘要中的旧指令。自然语言中的模型适用条件和撤销说明是软约束，不构成模型隔离。

会话 API 要求 session 仍在当前实例内存中；关闭或归档而未恢复的 session 无法从 header 编辑。UI 以 DSH 页面同源请求保存，不含浏览器端跨源写入支持。

## 安装

使用 DSH Plugin Manager 将本目录作为 bundle 安装。patch row id 为 `custom-instruction`，Config settings namespace 与之相同。

## 测试

运行 `npm test`。测试覆盖规则规范化、session/model 匹配、指令优先级、可见消息去重、compact 后恢复、内容更新与删除撤销、模型切换留存、fork 撤销与 session 隔离，以及模型目录分组、不可用模型保留、RemoteResult 失败、异步过期响应和 CAS 草稿保存。Host adapter、浏览器交互和部署后 storage backend 仍需安装后验证。
