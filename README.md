# ACX Harness

ACX Harness 是构建在 DeepSeek Harness 之上的 Agentic Customer Experience 运行时。官方 DSH AgentLoop 负责模型与工具循环；本仓库负责把 ACX Persona、Knowledge Search 和 Task SOP 运行策略接入该循环。

## 包结构

仓库只发布四个职责清晰的包：

- `@acx/dsh-agent-runtime`：Agent 核心。它提供 Persona、`knowledge_search`、每 turn 后端上下文和 ACX backend HTTP adapter，并承载后续 Task SOP 执行策略。
- `@acx/dsh-agent-http-ingress`：跨容器 HTTP/SSE 入口。它负责服务鉴权、session identity、并发与 turn 生命周期，不实现 Agent 行为。
- `@acx/dsh-agent-http-app`：可单独运行的 HTTP profile bundle。
- `@acx/dsh-agent-web-app`：可单独运行的官方 DSH Web profile bundle。

```text
@acx/dsh-agent-http-app
  ├─> @acx/dsh-agent-http-ingress ──> @acx/dsh-agent-runtime
  └─> @acx/dsh-agent-runtime

@acx/dsh-agent-web-app ─────────────> @acx/dsh-agent-runtime
```

一个 npm 包可以暴露多个 Cordis 插件入口。Agent Runtime 通过 `./agent`、`./backend-http`、`./preset-root` 和 `./invariant` 提供组合点，不再把定义、provider 和 tool 机械拆成多个发布包。HTTP 与 Web 不互相依赖，也不复制 Agent 代码。

## Agent 语义

当前 HTTP 路径会在每个用户 turn 的第一个 `agent/pre-step` 从 ACX backend 读取 App、Persona 和知识范围；同一个 turn 内使用固定结果，下一个 turn 重新读取，所以这些后台修改会在下一轮生效。Task SOP catalog 的后端读取尚未接入。

当前可用于模型回答的是静态 fallback Persona 与 `knowledge_search`；backend Persona 已进入 turn context，但在具备可持久重建的模型输入机制前不会替换 fallback Persona。Task SOP 目前只有领域类型，backend 尚返回空 catalog，激活工具、instructions 注入和 action tool 门控仍是下一阶段实现。其目标语义不是 DAG：激活后在下一次模型 step 注入 SOP instructions，并只开放该 SOP 允许的 action tools。所有 step 始终由官方 DSH AgentLoop 驱动。

当前不包含 FAQ 路由。外部业务 action 必须通过受控、强类型的 backend operation 或已安装插件执行；runtime 不执行后端保存的任意代码。

## 开发

要求 Node.js `^22.19.0 || >=24.0.0` 和 pnpm `11.7.0`：

```sh
corepack enable
corepack prepare pnpm@11.7.0 --activate
pnpm install --frozen-lockfile

pnpm test
pnpm typecheck
pnpm lint
pnpm build
pnpm check:package
```

## 跨容器 HTTP runtime

构建并启动示例：

```sh
docker build -t acx-harness/agent-http:0.1.0 .

export ACX_BACKEND_BASE_URL=http://go-control-plane:8080
export DEEPSEEK_API_KEY=your-key
docker compose -f deploy/docker-compose.example.yml up
```

Go facade 使用 `Authorization: Bearer <ACX_AGENT_HTTP_TOKEN>` 调用 TS ingress，并通过独立 header 传递当前用户的短期 ACX JWT：

```text
X-ACX-Delegated-Authorization: Bearer <current ACX JWT>
```

请求入口是 `POST /v1/agent/turns`，响应为 SSE：

```json
{
  "sessionId": "session-123",
  "tenantId": "tenant-1",
  "appId": "app-1",
  "userId": "user-1",
  "channel": "web",
  "requestId": "request-123",
  "message": "如何申请退款？",
  "metadata": {}
}
```

`sessionId` 首次使用时会与 `{ tenantId, appId, userId, channel }` 持久绑定。SQLite 数据库与自动派生的 `<database>.bindings` 目录共同组成可恢复状态，必须一起备份和恢复。

示例网络是 private Docker network，目前没有 Service Mesh/mTLS。跨主机或跨不可信网络部署时必须由基础设施提供 HTTPS 或 mTLS。

## Web UI

Web bundle 可以独立安装到官方 profile：

```sh
dsh plugin --profile web add @acx/dsh-agent-web-app@0.1.0
export DEEPSEEK_API_KEY=your-key
dsh --profile web --no-open
```

当前 Web profile 没有可信的 tenant/app/user binding adapter，因此用于验证 UI、preset、静态 Persona 与 AgentLoop，不调用 ACX backend。HTTP 与 Web 的详细命令分别见对应 package README。

## 发布

内部 Git tag 会生成四个 tarball、`manifest.json` 和 `SHA256SUMS`，并用最终 tarball 验证 HTTP/Web profile 安装。源码仓库与官方 DSH 仓库独立；安装 ACX 发布物不需要重新拉取或打包官方仓库。

```sh
pnpm release
```

完整流程见 [docs/releasing.md](docs/releasing.md)，架构与生命周期见 [docs/architecture.md](docs/architecture.md)。
