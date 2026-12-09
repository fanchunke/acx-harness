# ACX Harness

ACX Harness 是构建在 DeepSeek Harness 之上的 Agentic Customer Experience 运行时。官方 DSH AgentLoop 负责模型与工具循环；本仓库负责把 ACX Persona、Knowledge Search 和 Task SOP 运行策略接入该循环。

## 包结构

仓库只发布四个职责清晰的包：

- `@acx/dsh-agent-runtime`：Agent 核心。它提供 Persona、`knowledge_search`、只读 Task SOP、每 turn 后端上下文和 ACX Studio gRPC adapter。
- `@acx/dsh-agent-http-ingress`：跨容器 HTTP/SSE 入口。它负责服务鉴权、session identity、并发与 turn 生命周期，不实现 Agent 行为。
- `@acx/dsh-agent-http-app`：可单独运行的 HTTP profile bundle。
- `@acx/dsh-agent-web-app`：可单独运行的官方 DSH Web profile bundle。

```text
@acx/dsh-agent-http-app
  ├─> @acx/dsh-agent-http-ingress ──> @acx/dsh-agent-runtime
  └─> @acx/dsh-agent-runtime

@acx/dsh-agent-web-app ─────────────> @acx/dsh-agent-runtime
```

一个 npm 包可以暴露多个 Cordis 插件入口。Agent Runtime 通过 `./agent`、`./backend-grpc`、`./preset-root` 和 `./invariant` 提供组合点，不再把定义、provider 和 tool 机械拆成多个发布包。HTTP 与 Web 不互相依赖，也不复制 Agent 代码。

## Agent 语义

当前 HTTP ingress 在用户消息被认领时绑定精确 turn；runtime 在首个模型请求前的 `system-prompt/assemble` 中通过 ACX Studio 原生 gRPC 读取 App、Persona 和知识范围，并注入动态 Persona。同一个 turn 内使用固定结果，下一个 turn 重新读取。Task SOP catalog 的后端读取尚未接入。

启用知识能力时，`knowledge_search` 登记本轮稳定引用，`finalize_response` 校验模型已见的证据、正文引用和回答类型。HTTP 在最终工具成功、会话 flush 完成后发布完整答案、引用和 usage；不直接发布模型原始 chunk。动态 Persona、最终回答和部分生命周期代码已补齐，运行测试与真实联调尚未执行，具体边界见[架构说明](docs/architecture.md)。

只读 Task SOP 已实现发现、激活、切换和退出：成功工具结果提交后，在下一次模型请求注入 instructions，收紧知识范围并限制为五个只读工具。新 turn 重新校验选择，切换要求重新获取知识证据；所有 step 仍由官方 DSH AgentLoop 驱动。现有 gRPC backend 仍返回空 catalog，真实任务数据、适用条件和业务 action 尚未接入，详见 [Task SOP 边界](docs/task-sop.md)。

当前不包含 FAQ 路由。外部业务 action 必须通过受控、强类型的 backend operation 或已安装插件执行；runtime 不执行后端保存的任意代码。

## 开发范围与实现说明

目标是逐步以 TS runtime 替代 Python chat agent 的整体编排，迁移期间保留旧系统。当前只开发本仓库的 TS runtime、ingress 和 bundle，不修改原始 Go 项目或 `acx-protos`。先完善 App Persona、知识检索、带引用的最终回答和只读 SOP；Go 调用与产品适配需求留到后续评估。FAQ、真实 Task catalog/action 与转人工仍是后续能力。

- [架构说明](docs/architecture.md)：包职责、Agent 行为和 HTTP 生命周期。
- [gRPC 适配](docs/grpc-adapter.md)：四个 RPC 的映射、授权边界和生成基线。
- [只读 Task SOP](docs/task-sop.md)：任务选择、工具权限、知识范围及尚未接入的能力。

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

更新 ACX protobuf 后，使用同一份 `acx-protos` 源重新生成 runtime 内部的强类型 client：

```sh
ACX_PROTOS_DIR=/path/to/acx-protos \
  pnpm --filter @acx/dsh-agent-runtime generate:grpc
```

## 跨容器 HTTP runtime

构建并启动示例：

```sh
docker build -t acx-harness/agent-http:0.1.0 .

export ACX_STUDIO_GRPC_TARGET=go-control-plane:9800
export ACX_STUDIO_GRPC_TRANSPORT_SECURITY=plaintext
export DEEPSEEK_API_KEY=your-key
docker compose -f deploy/docker-compose.example.yml up
```

当前 TS HTTP 协议要求调用方使用 `Authorization: Bearer <ACX_AGENT_HTTP_TOKEN>`，并通过独立 header 传递后端接受的短期 ACX JWT。Go 消费端尚未接入，示例中的 Go 服务仅表示既有 gRPC 后端；调用适配、WebSDK/channel 身份桥接与多轮迁移留到后续评估。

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

[![Powered by DartNode](https://dartnode.com/branding/DN-Open -Source-sm.png)1(https:/ldartnode.com "Powered by DartNode - Free VPS for Open Source")
