# @acx/dsh-agent-http-server

为 DeepSeek Harness Agent 提供 Bearer 鉴权的 HTTP/SSE ingress。

这个 Cordis 插件只负责传输和 turn 生命周期：严格 JSON 校验、动态 credential resolution、每 session 单 active turn、Agent create/resume、文本 delta 过滤、断连取消和 SQLite flush barrier。创建或恢复 Agent 时，它调用 `ctx.acxAgentRuntime.createSetup(...)`，但不实现 SOP、知识库、模型策略或部署组合；这些能力由 runtime setup provider 注入。

配置：

```yaml
- id: acx-agent-http-server
  name: '@acx/dsh-agent-http-server'
  config:
    credentialRef: ACX_AGENT_HTTP_TOKEN
    cwd: /absolute/agent/workspace
    maxBodyBytes: 65536
```

插件要求 `acxAgentRuntime`、`agents`、`agentDefaultModel`、`credentials`、`sessions`、`sessionPersistence` 和 `webServer` 服务已经挂载。credential 在启动时必须存在且至少 32 UTF-8 字节，之后每个请求重新解析以支持轮换。

`sessionId` 是 Go 控制面分配的 opaque ID，允许 1–128 个 ASCII 字母、数字、点、下划线、冒号或连字符，并且必须以字母或数字开头。它不要求 UUID，因此可以直接承载 ACX Studio 当前的数字 session ID。
