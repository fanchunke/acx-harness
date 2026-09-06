# @acx/dsh-agent-http-ingress

为 DeepSeek Harness Agent 提供 Bearer 鉴权的 HTTP/SSE ingress。

这个 Cordis 插件只负责传输和 turn 生命周期：严格 JSON 校验、动态 credential resolution、每 session 单 HTTP active turn、Agent create/resume、文本 delta 过滤、断连收敛和 SQLite flush barrier。创建或恢复 Agent 时，它把经过验证的 ACX app binding 传给 `ctx.acxAgentRuntime.createSetup(...)`；本次请求的 delegated JWT 和 metadata 只有在相同 ingress message 被官方 AgentLoop 认领后，才会绑定到它的精确 turn。插件不实现 SOP、知识库、模型策略或部署组合；这些能力由 runtime setup provider 注入。

配置：

```yaml
- id: acx-agent-http-ingress
  name: '@acx/dsh-agent-http-ingress'
  config:
    credentialRef: ACX_AGENT_HTTP_TOKEN
    cwd: /absolute/agent/workspace
    bindingDirectory: /var/lib/dsh/sessions.db.bindings
    maxBodyBytes: 65536
```

插件要求 `acxAgentRuntime`、`agents`、`agentDefaultModel`、`credentials`、`sessions`、`sessionPersistence` 和 `webServer` 服务已经挂载。ingress credential 在启动时必须存在且至少 32 UTF-8 字节，之后每个请求重新解析以支持轮换。

`bindingDirectory` 是必填的绝对路径，用来保存 `sessionId` 对应的 ACX identity sidecar。插件在开始监听前创建并校验该目录，将目录权限固定为 `0700`，将每个 sidecar 文件权限固定为 `0600`。该目录必须与 SQLite session 数据一起持久化、备份和恢复。

调用 `/v1/agent/turns` 时，`Authorization: Bearer <ACX_AGENT_HTTP_TOKEN>` 只验证 Go facade 是否有权访问 TS runtime。若 runtime 已配置 ACX backend，请求还必须包含 `X-ACX-Delegated-Authorization: Bearer <ACX JWT>`；这个 delegated JWT 用于 ACX backend 的 tenant/user 授权，不属于 session binding，不写入 session log，也不缓存到下一 turn。transport 在 message 尚未被认领时只由当前 coordinator 持有它，认领后按 turnId 交给 runtime，并在 `turn/end` 或 Agent disposal 时清除；同一个 live session 可以在后续 turn 安全轮换 JWT。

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

`sessionId` 是 Go 控制面分配的 opaque ID，允许 1–128 个 ASCII 字母、数字、点、下划线、冒号或连字符，并且必须以字母或数字开头。它不要求 UUID，因此可以直接承载当前的数字 session ID。`tenantId`、`appId` 和 `userId` 使用相同的 1–128 字符规则；`channel` 使用相同字符集，但最多 32 个字符。`metadata` 是必填但允许为空的字符串 map，最多 64 项；key 必须非空、不得包含 Unicode control character，并且最多 128 UTF-8 bytes，value 最多 4096 UTF-8 bytes。未知顶层字段和非字符串 metadata value 都会被拒绝。

新 session 在创建 DSH 历史前会持久认领 `{ tenantId, appId, userId, channel }`。后续进程只有在 sidecar 完全匹配时才会创建或恢复 Agent；同一个 `sessionId` 携带不同绑定会返回 `SESSION_BINDING_MISMATCH`。如果 SQLite 已有 session 历史但 sidecar 不存在，请求会返回 `SESSION_BINDING_UNVERIFIED`，不会把已有模型历史隐式归属给本次请求。delegated JWT 和 `metadata` 都不参与持久 binding 的相等性判断，不写 session log 或 sidecar。它们通过 messageId→turnId 关联只对本 turn 可见；即使同一 Agent 将来接入其他 producer，也不会从 HTTP session lease 继承临时凭证。客户端在 message 被认领前断连时只移除自己的 inbox message，并在释放 lease 前 flush 这次持久 inbox 删除；认领后断连时该精确 turn 会完成并 flush，但不再向已关闭的 SSE 写入，也不会 broad-cancel 其他 producer。插件关闭时会先强制断开仍受背压阻塞的 SSE，再取消并等待 Agent 和持久化收敛，因此 shutdown 不依赖客户端继续读取数据。

该插件提供 HTTP ingress，但不终止 TLS。在同一容器网络内可以使用受限的内部 HTTP；只要 Go facade 和 TS runtime 跨主机、跨不可信网络或离开该私有网络，就必须在两端之间部署 HTTPS 或 mTLS。
