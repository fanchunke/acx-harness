# ACX Harness 架构

ACX Harness 在官方 DeepSeek Harness 上增加客服 Agent 行为。它不替换 `dsh-agent-loop`：官方 loop 继续负责模型请求、工具调用、取消和 session log，ACX 插件只通过公开扩展点提供 Persona、Knowledge Search 与 Task SOP 策略。

本文描述当前 TS 实现与已有约束。当前开发仅限本仓库，不修改原始 Go 项目或 `acx-protos`；Go 适配需求后续评估。

## 数据所有权

ACX Go backend 是当前 tenant、App、Persona 和知识库数据的权威来源。真实 Task SOP catalog 与 action 尚未接入；既有 Python Task V2 的复用、任务状态及执行授权的归属仍待评估。当前 HTTP ingress 在 `agent/inbox/claimed` 同步绑定精确 turn，runtime 在 awaited `system-prompt/assemble` 中通过 Go 的原生 gRPC listener 读取 App、Persona 和知识范围；一个 turn 内复用同一份不可变上下文，下一个 turn 重新读取。Task SOP catalog 的读取仍待后端接口接入。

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
- `./backend-grpc`：对 ACX Studio 原生 gRPC API 的有界 adapter；
- `./agent`：Persona、Knowledge Search 和只读 Task SOP 策略的 agent-scoped contributions；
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

当前只读实现提供 `task_list`、`task_activate` 和 `task_exit`，仅准入 enabled、无条件且不包含 action 的任务。匹配的成功工具结果提交选择，下一次真实模型 assembly 才注入 instructions 并切换权限；生效期间只开放三个任务工具、`knowledge_search` 和 `finalize_response`，展示过滤与执行 guard 同时生效。知识范围取 App 与任务范围的交集，任务变化清空可见证据，保留本轮证据编号和预算。同一步先检索后激活仍使用旧范围，切换之后的工具必须等待下一请求。

同一缓存 Agent 的选择提示在新 turn 对当前 catalog 重新校验；删除、禁用、内容变化或新增条件/action 都会撤销选择。Agent 回收或重启后不从历史恢复选择。真实 catalog、条件评估和 action executor 尚未接入；未来 action 必须由受控、强类型的 backend operation 或明确安装的插件执行，TS 不执行配置中保存的任意代码。完整边界见 [Task SOP](task-sop.md)。

当前 runtime 已实现动态 Persona 装配、静态 fallback、Knowledge Search 和最终回答工具。每 turn 证据登记使用 K1/K2 身份，最终工具只接受本次模型请求前已经可见的来源；原文 URL/FileID 不进入模型输出，后续由 Go 做原文访问投影。事实答案必须有正文引用，澄清和社交回复无需检索，空检索或失败可以产生 limitation。工具执行体只保存候选答案，成功的工具结果才确认最终答案。

检索的未认证/无权限错误归为 `denied`，服务失败归为 `unavailable`；聚合优先级为 `nonempty > denied > unavailable > empty > not_searched`。后续失败或空结果不抹掉已知拒绝，也不撤销此前已成功交付给模型的本轮证据。最终回答门禁仍使用模型请求前的可见快照；执行中的工具不能通过提前登记来源获得引用权限。

引用扫描保留匹配的反引号 code span、fenced code 和反斜杠转义标记，它们不满足事实答案的引用要求。code span 不跨空白行或 fence；这是明确的 Markdown 子集，未给 HTML、链接地址或嵌套列表/引用块等扩展例外。anchors 按移除真实引用标记后的原始 Markdown 字符串计算 Unicode code points，持久化结果使用同一规则解析。

当前安装的 DSH `0.1.2-alpha.2` 先组装 system prompt，再触发 `agent/pre-step`；因此动态 Persona 使用更早的 assembly waterfall，pre-step 仅复用同 turn 的解析结果。SOP assembly 等待上下文解析后才读取本轮任务。实际 system/tools 由 `request/header` 记录。新增代码尚未运行行为测试或真实联调，编译与静态检查不代替行为验收。

当前范围不包含 FAQ 路由。以后增加时应作为可选的 Agent routing contribution，不改变 Knowledge Search、Task SOP 或官方 AgentLoop。

## HTTP turn 生命周期

```text
HTTP caller request
  -> ingress Bearer authentication
  -> validate tenant/app/user/session binding
  -> claim or restore the DSH Agent
  -> runtime resolves current Persona/KB/SOP context
  -> official DSH AgentLoop runs model/tool steps
  -> optional tool.progress for observed calls/results
  -> validated final result + session flush
  -> one complete assistant.delta + turn.completed result
  -> turn cleanup
```

`@acx/dsh-agent-http-ingress` 为每个 `sessionId` 持久绑定 `{ tenantId, appId, userId, channel }`。sidecar 在创建新 DSH session 历史之前写入；恢复时必须完全匹配。SQLite 已有 session 而 sidecar 缺失时 fail closed，不能用当前请求重新认领旧历史。

delegated ACX JWT 通过 `X-ACX-Delegated-Authorization` 只绑定当前 turn，结束或 Agent disposal 时清除。`ACX_AGENT_HTTP_TOKEN` 是独立的 ingress 服务凭证。

coordinator 的失败终态带有冻结的诊断快照：请求/session/turn 标识、实际持久化状态、是否已有校验通过的最终工具结果和已知 usage；不发布候选答案、证据或凭证。flush 必须实际返回成功才能标记 `confirmed`，挂起的 barrier 不因需要输出快照而跳过。终态排队后禁止后续业务帧，交付失败转入断连清理，不补发第二个终态。快照不提供恢复或自动重试语义。

工具阶段通过新增 `tool.progress` 事件提供，仅投影 `knowledge_search`、`finalize_response`、`task_list`、`task_activate` 和 `task_exit`。`called` 对应调用进入调度，`completed` / `failed` 对应本次 live 调用的 append 结果；它们不代表执行百分比、实际完成顺序或持久化成功，任务工具完成也不代表指令已在当前模型请求生效。每帧包含请求/session/turn/step、本轮 T1/T2 公共调用标识、固定工具名和阶段，不包含参数、正文或原始调用 ID。进度复用现有 SSE 队列和超时，最多跟踪 64 个调用；去重、step/callId/来源事件序号关联及结束/断连门禁在 coordinator 内完成，最终答案仍需原有校验与 flush。

Go 当前仍调用 Python，尚未接入本 TS HTTP runtime。后续评估调用适配、结果到产品响应的映射、来源权限投影和业务落库；WebSDK/channel 授权桥接与多轮历史关系也需进一步确定。本阶段只完善 TS 能力和接口说明，不实施这些 Go 改动。

默认限制为每 turn 8 次模型请求、6 次检索和 120 秒执行时间；SSE 写操作默认超时 10 秒。请求体读取另有默认 10 秒的总期限与断连取消，在获取会话 lease 前生效；超时以 HTTP 408 结束并关闭连接，不启动 Agent。SSE 默认每 15 秒安排固定注释心跳，与业务输出串行，不增加业务事件；背压下最多一个待处理心跳，终态或断连后停止。

idle Agent 在无 lease、无待处理消息且 flush 成功后回收，缓存目标 100 个、idle TTL 15 分钟。ingress 关闭等待默认最多 30 秒：先停止接入与维护，取消请求，等待 turn 实际结束和 flush，再 flush/dispose 池中剩余 Agent。关闭超时或持久化失败会明确报错，不跳过 barrier，也不重新开放入口。此上限仅针对本 ingress 的等待；其他 Cordis 插件或依赖仍可能阻碍进程退出。挂起清理只在当前进程中保留，强制退出后的未落盘内容恢复仍未实现。上述行为仍待运行验证。

## 部署边界

HTTP app 以 DSH profile 启动，没有自定义 executable。容器把 SQLite 和 `<database>.bindings` 放在同一个持久卷。示例使用 private Docker network；这只能限制可达性，不能替代跨主机加密。跨主机或跨不可信网络必须提供 HTTPS 或 mTLS。

Web app 当前缺少可信 tenant/app/user activation adapter，因此不挂载 backend adapter，并显式关闭 Knowledge Search。它用于单独测试官方 UI、preset、静态 Persona 与 AgentLoop。后续 Web adapter 必须调用同一个 runtime setup service，不能复制后端 client、知识检索或 SOP 实现。

## 当前后端适配约束

现阶段不要求 Go 增加统一 Agent API。`./backend-grpc` 在一次 turn resolve 中并行调用既有 App、Persona 与 KnowledgeBase protobuf service，并统一负责 deadline、取消和 authorization metadata。进程复用 gRPC channel，但每个 turn 重新调用服务，因此不缓存后台配置。底层 protobuf 类型只存在于 adapter 内部，不泄漏到 Agent 领域接口。

只有后端真实提供的字段和操作才能发布为 runtime 能力。完整 Task SOP 至少需要 `whenToUse`、`instructions`、适用条件、action schema 与知识范围；缺少安全 action executor 时，runtime 只能执行对话指导和知识检索，不能把配置条目宣称为可执行操作。
