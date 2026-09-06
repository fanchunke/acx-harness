# ACX Harness 架构

ACX Harness 在官方 DeepSeek Harness 上增加客服 Agent 行为。它不替换 `dsh-agent-loop`：官方 loop 继续负责模型请求、工具调用、取消和 session log，ACX 插件只通过公开扩展点提供 Persona、Knowledge Search 与 Task SOP 策略。

## 数据所有权

ACX Go backend 是 tenant、App、Persona、知识库、Task SOP 和业务 action 的权威来源。当前 HTTP 路径在每个用户 turn 的第一个 `agent/pre-step` 读取 App、Persona 和知识范围；一个 turn 内复用同一份不可变上下文，下一个 turn 重新读取。Task SOP catalog 的读取仍待后端接口接入。这样已接入的后台修改会在下一轮生效，同时避免一次回答的多个模型 step 使用不同配置。

模型可见的 Persona、SOP instructions、候选说明和 tool schema 必须通过 DSH 的模型输入与 session log 可重建。服务 token、delegated JWT 和只用于后端授权的 metadata 属于临时请求数据，不能写入模型历史或 sidecar。

## 四个发布包

```text
packages/
  agent/runtime/                    @acx/dsh-agent-runtime
  transport/agent-http-ingress/     @acx/dsh-agent-http-ingress
  bundle/agent-http-app/             @acx/dsh-agent-http-app
  bundle/agent-web-app/              @acx/dsh-agent-web-app
```

`@acx/dsh-agent-runtime` 是一个内聚的 capability package，并通过多个 Cordis 入口组合不同 scope：

- `.`：host service 与 Agent setup；
- `./backend-http`：对现有 ACX HTTP API 的有界 adapter；
- `./agent`：Persona、Knowledge Search，以及后续 Task SOP 策略的 agent-scoped contributions；
- `./preset-root`：Web profile 使用的 preset root；
- `./invariant`：运行时关系检查。

Capability Definition、Provider 与 Consumer 在同一个 npm 包中共同演进。它们仍是独立模块和 Cordis effects，但不机械拆成多个发布物；只有出现独立使用者或独立发布节奏时才提取新包。

HTTP ingress 只依赖 runtime 的公开 host service。两个 app 都是 `dsh.bundle.patch` patch layer：HTTP app 组合 runtime、backend adapter、agent contribution 与 ingress；Web app 只组合 runtime 和 preset。HTTP 与 Web 不互相依赖。

## Agent 行为

Persona 是每个 App 的当前 Agent 指导，不是独立 capability。Knowledge Search 是始终由 runtime 定义的模型工具，但只有存在可信 backend binding 时才启用。模型只能提交自然语言 query；tenant、App 和知识库 allowlist 来自当前 turn 的可信上下文。

Task SOP 不是 workflow graph，也不创建另一套执行循环。每条 SOP 包含：

- 稳定 ID 与显示名称；
- `whenToUse`，用于模型选择何时激活；
- `instructions`，用于激活后的后续模型 step；
- enabled、时间和标签等适用条件；
- 允许的 action descriptors；
- 可选的 SOP 专属知识范围。

这是 Task SOP 的目标语义：Agent 获得 SOP 发现/激活能力；激活后，runtime 在下一次模型 step 注入该 SOP 的 instructions，并只开放它允许的 action tools。激活状态在新 turn 开始时对当前 catalog 重新校验；已删除、禁用或不再适用的 SOP 不会继续生效。action 必须由受控、强类型的 backend operation 或明确安装的插件执行，TS 不执行配置中保存的任意代码。

当前 runtime 已实现静态 fallback Persona 与 Knowledge Search。Backend Persona 已进入 turn context，但动态 prompt 注入尚未实现，不能宣称 backend Persona 已参与模型回答。Task SOP 仅完成领域类型，backend 暂时返回空 catalog；激活工具、prompt/tool 门控和 action executor 尚未实现，不能作为当前可用能力对外声明。

当前范围不包含 FAQ 路由。以后增加时应作为可选的 Agent routing contribution，不改变 Knowledge Search、Task SOP 或官方 AgentLoop。

## HTTP turn 生命周期

```text
Go request
  -> ingress Bearer authentication
  -> validate tenant/app/user/session binding
  -> claim or restore the DSH Agent
  -> runtime resolves current Persona/KB/SOP context
  -> official DSH AgentLoop runs model/tool steps
  -> SSE projection
  -> turn cleanup
```

`@acx/dsh-agent-http-ingress` 为每个 `sessionId` 持久绑定 `{ tenantId, appId, userId, channel }`。sidecar 在创建新 DSH session 历史之前写入；恢复时必须完全匹配。SQLite 已有 session 而 sidecar 缺失时 fail closed，不能用当前请求重新认领旧历史。

delegated ACX JWT 通过 `X-ACX-Delegated-Authorization` 只绑定当前 turn，结束或 Agent disposal 时清除。`ACX_AGENT_HTTP_TOKEN` 是独立的 ingress 服务凭证。

## 部署边界

HTTP app 以 DSH profile 启动，没有自定义 executable。容器把 SQLite 和 `<database>.bindings` 放在同一个持久卷。示例使用 private Docker network；这只能限制可达性，不能替代跨主机加密。跨主机或跨不可信网络必须提供 HTTPS 或 mTLS。

Web app 当前缺少可信 tenant/app/user activation adapter，因此不挂载 backend adapter，并显式关闭 Knowledge Search。它用于单独测试官方 UI、preset、静态 Persona 与 AgentLoop。后续 Web adapter 必须调用同一个 runtime setup service，不能复制后端 client、知识检索或 SOP 实现。

## 当前后端适配约束

现阶段不要求 Go 增加统一 Agent API。`./backend-http` 可以在一次 turn resolve 中拼接多个既有 endpoint，并统一负责超时、取消、ProtoJSON 校验和授权。底层 Go protobuf service 名可以保留原样，但不泄漏到公开 npm 包名和领域接口。

只有后端真实提供的字段和操作才能发布为 runtime 能力。完整 Task SOP 至少需要 `whenToUse`、`instructions`、适用条件、action schema 与知识范围；缺少安全 action executor 时，runtime 只能执行对话指导和知识检索，不能把配置条目宣称为可执行操作。
