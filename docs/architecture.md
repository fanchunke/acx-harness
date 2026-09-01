# ACX Harness architecture

本文记录 ACX Studio、现有 Python Agent Chat 与 ACX Harness 之间的目标分工。它描述当前代码事实和迁移方向，不把尚未存在的后端接口写成已经可用的能力。

## 当前参考实现

Go 服务 `acx-studio-server` 已经是租户、App、客户会话和知识库的业务控制面。它从 Bearer JWT 建立 tenant/user context，按租户隔离数据库，持有 App timezone/conversation mode、Persona/模型配置、AgentSession/AgentMessage，并提供 `KnowledgeBaseService.RetrieveChunks`。现有 `ChatAgentService` 自己不运行 Agent，而是加载历史和配置后把请求转发给 Python。

Python `agentic_cx` 的 Agent Chat 是无 checkpointer 的执行器。它每次请求通过 `langchain.agents.create_agent` 创建标准循环，把 Task V2 映射成 skill，用 `activate_skill` 和 middleware 控制当前可见工具，并通过 `RetrieveChunks` 做知识检索。`activated_skills` 的持久化仍由 Go/Redis 完成。Task V2、Capability code 和 Credential 当前位于 Python 自己的数据模型中；这不是 Go `Intent + TaskGraph` 的同一套运行时模型。

因此不能把当前 Go 仓库误认为已经提供了完整 SOP executor，也不能把 Python 的 `exec(code_source)` 原样搬到 TS。删除 Python Agent loop 之前，SOP 的发布模型和 capability 执行协议必须回到 Go/proto 控制面。

## 目标数据所有权

| 数据 | 权威所有者 | TS Harness 的职责 |
| --- | --- | --- |
| tenant、App、用户和渠道绑定 | Go | 只使用 Go 已授权的 session identity，不接受模型或浏览器提交 scope ID |
| 客户会话和产品侧消息投影 | Go | 输出稳定事件给 Go，供产品历史、人工协作和审计使用 |
| 模型历史、tool call 和运行步骤 | DSH session log | create/resume、模型请求重建、工具事件和 checkpoint |
| Persona、模型策略、可用 SOP、知识范围 | Go 的版本化 runtime manifest | 在 Agent 发布前解析固定版本并注册 session-scoped prompt/tools |
| 向量检索 | Go `RetrieveChunks` 及其 runtime facade | 只提交 query 和 opaque session binding，返回证据与 citation |
| SOP/capability 状态 | Go runtime service；DSH 记录模型可见快照 | 选择、执行和恢复，不运行后台下发的任意 TS/Python 源码 |

Go 的业务 transcript 与 DSH 的模型 session log 可以同时存在，但不能都声称自己能够独立重建模型上下文。目标模式是：Go 管业务绑定和产品投影，DSH 管模型运行历史；Go 不再在每个 turn 向 TS 重发完整模型 history。

## 运行路径

```text
browser/channel
      |
      v
Go ChatAgent facade
  - auth / tenant / app / user
  - business session and public event projection
      |
      | Bearer service credential + opaque sessionId
      v
@acx/dsh-agent-http-server
      |
      | ctx.acxAgentRuntime.createSetup(...)
      v
@acx/dsh-agent-runtime
      |
      | future ACX Studio provider
      +--> versioned runtime manifest
      +--> knowledge capability
      +--> SOP capability
      |
      v
DSH Agent + durable session log
```

HTTP create/resume 已经调用共享 setup seam。官方 Web controller 当前只挂载静态 preset；要获得同样的动态绑定，后续 ACX Web activation adapter 必须在官方 `presets.mount(agentCtx, id)` 之后，从 `agentCtx.acxAgentRuntime` 调用同一 setup provider。Web app 不应复制 manifest、knowledge 或 SOP 代码。

## Go 控制面仍缺少的 runtime API

现有 `IntentService` 是配置 CRUD，`RetrieveChunks` 是原始 KB 检索，`ChatAgentService` 又是执行入口；它们不能替代一个面向 Agent Runtime 的窄接口。下一步应在 `acx-protos` 中 proto-first 定义 `AgentRuntimeService`，由 Go 实现，至少包含：

- 按已授权 session 解析固定版本 runtime manifest；
- 按 session 和 manifest revision 检索知识，不让模型传 tenant/app/dataset ID；
- 返回当前有效且已按 time/tag/enablement 过滤的 SOP 候选；
- 激活 SOP、执行 capability 和请求人工转接的显式命令；
- capability 输入/输出 schema 与稳定错误码；
- 不返回解密后的模型或业务凭证。

在这个 proto 存在前，TS 只实现 provider seam 和可测试的 domain contract，不虚构一个与 Go 无法对接的 REST API。

## 包边界

现有包保持不变。后续包使用下面的明确命名：

- `@acx/dsh-agent-runtime-acx-studio`：从 Go `AgentRuntimeService` 解析 session manifest，并注册 runtime setup provider；
- `@acx/dsh-knowledge`：知识检索 Service Definition；
- `@acx/dsh-knowledge-acx-studio`：调用 Go runtime knowledge RPC 的 provider；
- `@acx/dsh-tool-knowledge-search`：只暴露 `query` 的模型工具；
- `@acx/dsh-sop`：SOP catalog/activation/execution Service Definition；
- `@acx/dsh-sop-acx-studio`：Go runtime SOP provider；
- `@acx/dsh-tool-sop`：模型可见的 SOP 发现、激活和执行工具；
- `@acx/dsh-handoff` 与 `@acx/dsh-tool-handoff`：人工转接状态与模型工具。

App 包只做 profile 组合，HTTP transport 只做 ingress/turn lifecycle，provider 才调用 Go。HTTP 和 Web 通过 `@acx/dsh-agent-runtime` 的 setup seam 复用同一套动态组合。

## DSH session 事件限制

当前固定的 DSH `0.1.2-alpha.2` 会在恢复时拒绝其构建目录之外的 required `SessionEventMap` 类型，而公开的 `Session.append` 也不能为外部事件写入 `ignorable: true`。因此 ACX 包当前不应依赖自定义 required session event 来恢复 manifest 或 active SOP。

模型可见的动态 Persona/SOP/knowledge policy 应通过 `systemPrompt.context` 生成 DSH 已知的 durable `user/message` runtime-context snapshot；authoritative manifest revision 和 active SOP 状态由 Go session runtime service 返回。若未来要让 DSH 独立拥有这些结构化状态，需要先在官方 DSH 补齐外部 required event 的可恢复机制，而不是在 ACX 包里绕过 persistence 校验。

## 迁移顺序

1. 在 `acx-protos` 和 Go 中增加 `AgentRuntimeService.ResolveSessionRuntime` 与 session-scoped knowledge RPC。
2. 实现 `@acx/dsh-agent-runtime-acx-studio`、`@acx/dsh-knowledge`、provider 和 `knowledge_search` tool，完成第一个真实纵向切片。
3. 让 Go ChatAgent facade 只向 `/v1/agent/turns` 发送当前用户消息并投影 TS 的稳定流事件，不再把 Python 的完整 history/activated state request 当作新协议。
4. 把 Python Task V2 配置迁入 Go 的版本化 SOP manifest，使用受控 capability RPC 替代动态代码执行。
5. 实现 SOP activation/execution、handoff 和 richer public stream events。
6. 增加 ACX Web activation adapter，复用相同 setup provider，并完成 HTTP/Web parity 测试。
