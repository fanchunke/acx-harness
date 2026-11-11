# @acx/dsh-agent-http-ingress

为 DeepSeek Harness Agent 提供 Bearer 鉴权的 HTTP/SSE ingress。

这个 Cordis 插件只负责传输和 turn 生命周期：严格 JSON 校验、动态 credential resolution、每 session 单 HTTP active turn、Agent create/resume、最终结果投影、断连收敛和 SQLite flush barrier。创建或恢复 Agent 时，它把经过验证的 ACX app binding 传给 `ctx.acxAgentRuntime.createSetup(...)`；本次请求的 delegated JWT 和 metadata 只有在相同 ingress message 被官方 AgentLoop 认领后，才会绑定到它的精确 turn。插件不实现 SOP、知识库、模型策略或部署组合；这些能力由 runtime setup provider 注入。

配置：

```yaml
- id: acx-agent-http-ingress
  name: '@acx/dsh-agent-http-ingress'
  config:
    credentialRef: ACX_AGENT_HTTP_TOKEN
    cwd: /absolute/agent/workspace
    bindingDirectory: /var/lib/dsh/sessions.db.bindings
    maxBodyBytes: 65536
    bodyReadTimeoutMs: 10000
    turnTimeoutMs: 120000
    heartbeatIntervalMs: 15000
    shutdownTimeoutMs: 30000
    maxCachedSessions: 100
    idleTimeoutMs: 900000
```

插件要求 `acxAgentRuntime`、`agents`、`agentDefaultModel`、`credentials`、`sessions`、`sessionPersistence` 和 `webServer` 服务已经挂载。ingress credential 在启动时必须存在且至少 32 UTF-8 字节，之后每个请求重新解析以支持轮换。

`bindingDirectory` 是必填的绝对路径，用来保存 `sessionId` 对应的 ACX identity sidecar。插件在开始监听前创建并校验该目录，将目录权限固定为 `0700`，将每个 sidecar 文件权限固定为 `0600`。该目录必须与 SQLite session 数据一起持久化、备份和恢复。

调用 `/v1/agent/turns` 时，`Authorization: Bearer <ACX_AGENT_HTTP_TOKEN>` 只验证调用方是否有权访问 TS runtime。若 runtime 已配置 ACX backend，请求还必须包含 `X-ACX-Delegated-Authorization: Bearer <ACX JWT>`；这个 delegated JWT 用于 ACX backend 的 tenant/user 授权，不属于 session binding，不写入 session log，也不缓存到下一 turn。transport 在 message 尚未被认领时只由当前 coordinator 持有它，认领后按 turnId 交给 runtime，并在 `turn/end` 或 Agent disposal 时清除；同一个 live session 可以在后续 turn 安全轮换 JWT。

请求体必须完整提供本轮的 ACX app binding：

```http
POST /v1/agent/turns
Authorization: Bearer <ACX_AGENT_HTTP_TOKEN>
X-ACX-Delegated-Authorization: Bearer <当前 tenant/user 的短期 ACX JWT>
Content-Type: application/json
Accept: text/event-stream
```

```json
{
  "requestId": "turn-0198f0c7",
  "sessionId": "1987654321098765432",
  "tenantId": "tenant-1",
  "appId": "support-app",
  "userId": "user-123",
  "channel": "web",
  "message": "如何修改收货地址？",
  "metadata": {
    "locale": "zh-CN",
    "membership": "gold"
  }
}
```

`sessionId` 是可信调用方分配的 opaque ID，允许 1–128 个 ASCII 字母、数字、点、下划线、冒号或连字符，并且必须以字母或数字开头。它不要求 UUID，因此可以直接承载当前的数字 session ID。`tenantId`、`appId` 和 `userId` 使用相同的 1–128 字符规则；`channel` 使用相同字符集，但最多 32 个字符。`metadata` 是必填但允许为空的字符串 map，最多 64 项；key 必须非空、不得包含 Unicode control character，并且最多 128 UTF-8 bytes，value 最多 4096 UTF-8 bytes。未知顶层字段和非字符串 metadata value 都会被拒绝。

新 session 在创建 DSH 历史前会持久认领 `{ tenantId, appId, userId, channel }`。后续进程只有在 sidecar 完全匹配时才会创建或恢复 Agent；同一个 `sessionId` 携带不同绑定会返回 `SESSION_BINDING_MISMATCH`。如果 SQLite 已有 session 历史但 sidecar 不存在，请求会返回 `SESSION_BINDING_UNVERIFIED`，不会把已有模型历史隐式归属给本次请求。delegated JWT 和 `metadata` 都不参与持久 binding 的相等性判断，不写 session log 或 sidecar。它们通过 messageId→turnId 关联只对本 turn 可见；即使同一 Agent 将来接入其他 producer，也不会从 HTTP session lease 继承临时凭证。客户端在 message 被认领前断连时只移除自己的 inbox message，并在释放 lease 前 flush 这次持久 inbox 删除；认领后断连时该精确 turn 会完成并 flush，但不再向已关闭的 SSE 写入，也不会 broad-cancel 其他 producer。插件关闭时会先强制断开仍受背压阻塞的 SSE，再取消并等待 Agent 和持久化收敛，因此 shutdown 不依赖客户端继续读取数据。

## 最终结果与资源边界

事件顺序为 `turn.accepted` → 可选的 `tool.progress` → 一次完整 `assistant.delta` → `turn.completed`，失败则以 `turn.failed` 结束。HTTP 不发送 raw assistant chunks。启用 backend 时，答案来自成功的 `finalize_response` 工具结果；没有最终结果时返回 `FINAL_RESPONSE_MISSING`。静态 profile 使用最后一条完整且未中断的 assistant/message。成功答案和终态均在本轮 session flush 完成后发送。

`tool.progress` 允许客户端在等待答案时展示工具阶段。当前投影 `knowledge_search`、`finalize_response`、`task_list`、`task_activate` 和 `task_exit`：

```text
event: tool.progress
data: {"requestId":"turn-0198f0c7","sessionId":"1987654321098765432","turnId":1,"step":1,"toolCallId":"T1","toolName":"knowledge_search","status":"called"}
```

`status` 为 `called`、`completed` 或 `failed`。`called` 表示调用进入调度，可能尚未执行或随后被取消；后两者表示已观察到成功/错误工具结果，不表示本轮持久化、最终答案交付或业务操作收据。并行结果沿 DSH 提交顺序输出，不能据此推算实际执行完成顺序或耗时。

任务工具的进度不包含任务参数、指令或 metadata。`task_activate` / `task_exit` 的 `completed` 也不表示当前模型请求已切换任务；指令与知识范围在下一步骤生效，见[只读 Task SOP](../../../docs/task-sop.md)。

`toolCallId` 是 TS 为本轮分配的 T1/T2 标识，内部按 step 和原始调用 ID 关联，并验证结果引用的 DSH 调用事件序号；下一轮重新编号。同一步重用 ID 时只跟踪首个已登记调用，其他调用结果不能结束它。不输出模型/provider 的原始 ID、参数、结果正文、metadata 或错误详情。未知工具、未关联结果、重复事件和结果内容替换均不投影。每轮最多跟踪 64 个调用、发送 128 帧进度，超过后继续执行工具及最终回答，只省略新调用进度。

进度与心跳、最终输出共用串行写入和写超时；执行结束后不再接收新进度，断连/关闭后跳过尚未发送的进度。进度发送失败仍等待当前 turn 结束和实际 flush，不能提前释放请求。进度不会补齐中断调用的结果，也不支持 SSE 重放；调用方必须以 `turn.completed` / `turn.failed` 判断本轮结果，不能靠进度判断可重试或重复执行。

`turn.completed.data.result` 包含 `kind`、`answer`、`citations`、`evidenceStatus` 和 `usage`。引用以本轮 K1/K2 为身份，anchors 的 `textOffset` 按答案 Unicode code points 计算。usage 是 `{ inputTokens, outputTokens, totalTokens }`；失败重试或计量缺失时为 `null`。调用方应消费此结果作为权威答案，不能依赖逐 token 输出时序。当前仅实现 TS 输出，Go 消费、产品响应映射和适配需求留到后续评估，尚未运行联调。

coordinator 发出的 `turn.failed.data.snapshot` 提供本轮诊断信息：`requestId`、`sessionId`、`turnId`（尚未认领时为 `null`）、`persistence`、`hasValidatedResponse` 和 `usage`。它不携带答案、证据、metadata 或凭证。`hasValidatedResponse` 仅表示曾收到匹配本轮的成功 `finalize_response` 结果，不表示它已交付；静态 profile 的候选文本不会设置此字段。usage 沿用成功结果的计量规则，已知零值保留为零，未知为 `null`。

`persistence` 有 `not_attempted`、`pending`、`confirmed`、`failed` 四种值；只有真实 flush 返回 `true` 才是 `confirmed`，返回 `false` 或抛错均为 `failed`。挂起的 flush 仍须等待，不能为了输出快照绕过持久化门禁。快照是发送时冻结的诊断数据，不是恢复接口或重试许可；coordinator 之外、尚未接管 turn 的错误可以没有 snapshot。终态一旦排队便不再追加业务帧，终态发送或关闭连接失败时直接收敛传输，不再补发第二个终态。

请求体读取默认最多 10 秒，由 `bodyReadTimeoutMs` 配置；这是开始读取后的总期限，不因新 chunk 到达而重置。超时返回 HTTP 408 / `REQUEST_TIMEOUT` 并关闭不可复用的连接；断连停止读取，不再回包。这些路径发生在获取会话 lease 和启动 Agent 之前，结束时清除读取定时器与取消监听器。该期限不覆盖前置凭据解析或 HTTP header 接收。

执行 deadline 默认 120 秒，取消只针对本请求认领的 turn；SSE send/drain/end 各自默认最多等待 10 秒。执行期间默认每 15 秒安排一帧 `: heartbeat` SSE 注释，`heartbeatIntervalMs: 0` 可禁用。它不新增业务事件或携带身份数据，与业务输出共用串行写入和写超时；背压时最多等待一个心跳，不不断排队。终态排队、断连和关闭时停止心跳。

每分钟扫描 idle 缓存，只有无 lease、无待处理消息且 flush 成功的 Agent 才能被回收。缓存目标是软上限，活跃请求或持久化失败时允许超出。服务关闭时先停止接入和缓存维护、取消 HTTP 请求，再等待 turn 的实际 idle/flush，最后对池中 Agent 确认 flush 后释放；闲置和迟到创建的 Agent 也受该门禁约束。

`shutdownTimeoutMs` 默认 30 秒，覆盖该 ingress 的关闭等待，包括未结束的请求和持久化。超时以 `IngressShutdownTimeoutError` 报告关闭未完成，flush 失败也不会记为关闭成功；不会为满足时间上限跳过 flush 或重跑 turn。尚未结束的清理仍保留在当前进程，迟到的完成或拒绝均被观察，关闭入口不会重新开放。重复关闭等待同一结果。

该期限不保证整个 DSH/Node 进程按时退出：Cordis 还会卸载其他插件，未响应取消的依赖仍可能挂起。进程强制退出后的未落盘内容恢复、跨实例隔离和重启恢复尚待实现，不能把内存中保留的清理状态当成已持久化记录。新增行为尚未运行测试或真实联调，详见[架构与生命周期说明](../../../docs/architecture.md)。

该插件提供 HTTP ingress，但不终止 TLS。在同一容器网络内可以使用受限的内部 HTTP；只要 Go facade 和 TS runtime 跨主机、跨不可信网络或离开该私有网络，就必须在两端之间部署 HTTPS 或 mTLS。
