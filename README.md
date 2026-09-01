# ACX Harness

ACX 是 Agentic Customer Experience。这个仓库保存 ACX 自己维护的 DeepSeek Harness（DSH）扩展；它依赖已发布的 DSH npm 包，不 fork、vendor 或重新打包官方仓库。

当前版本提供四个职责明确的包：

- `@acx/dsh-agent-runtime`：HTTP 与 Web 共用的 ACX Agent 核心组合，统一维护基础客服行为、`acx-customer-support` preset 和发布前 session setup seam；后续 provider 通过这个 seam 组合 SOP、知识检索和会话上下文。
- `@acx/dsh-agent-http-server`：Bearer 鉴权的 HTTP/SSE Cordis 插件，负责 Agent turn、流式输出、单 session 并发控制和持久化 checkpoint。
- `@acx/dsh-agent-http-app`：可安装到 DSH profile 的 HTTP 应用组合，负责 CLI、SQLite、WebServer、默认模型和安全的无编码工具配置；组合共享 runtime 与 HTTP server。
- `@acx/dsh-agent-web-app`：安装在官方 `web` profile 上的 Web 应用组合，只负责选择共享 preset 和 SQLite 持久化；不依赖 HTTP app 或 HTTP server。

依赖方向保持单向：

```text
dsh-agent-http-app ──> dsh-agent-http-server ──> dsh-agent-runtime
                   └───────────────────────────> dsh-agent-runtime

dsh-agent-web-app  ──> dsh-agent-runtime
```

`agent-http-server` 只依赖 runtime 的 setup 接口，不知道 Web、知识库或 SOP 实现；`agent-runtime` 也不知道具体 provider 使用 HTTP 还是 gRPC。两个 app 不互相依赖，客服 persona、preset 和动态组合入口只有一份实现。

## 本地开发

要求 Node.js `^22.19.0 || >=24` 和 pnpm `11.7.0`。

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm build
pnpm check:package
```

所有 DSH 包固定在 `0.1.2-alpha.2`。正常安装只从 npm registry 获取官方包，不需要拉取 `deepseek-harness` 官方源码。

ACX 包的正式内部 Git 发布会为每个 tag 生成四个预构建 tarball、`manifest.json` 和 `SHA256SUMS`，并用最终产物完成 HTTP/Web profile 安装测试。版本、CI、安装与回滚步骤见 [内部 Git 发布流程](docs/releasing.md)。

四个包没有被合并成一个 bundle：可以只安装底层 HTTP transport、在自己的组合中复用 Agent Runtime、只运行跨容器 HTTP app，或者只使用 Web UI app。安装 HTTP/Web app 时，包管理器会正常安装它声明的共享 runtime 依赖，不需要拉取官方仓库。各包的精确命令见对应目录的 README。

## 多租户配置边界

npm 包只承载稳定代码能力，不为租户、App、知识库或 SOP 单独发包。租户/App 鉴权、知识库发布版本、SOP 定义与状态、模型策略和权限由 Go 后台管理；TS runtime 在会话开始时取得一个带版本的运行清单，并在整段会话内固定该版本。知识检索和 SOP 工具只使用服务端绑定的上下文标识，不接受模型或浏览器自行提供 tenant、app、knowledge-base 或 SOP id。

当前代码已经让 HTTP 的 create/resume 走共享的发布前 setup seam，但还没有注册 ACX Studio provider；所以当前 Web UI 和 HTTP app 仍只使用静态客服 persona。连接 ACX 后台的 runtime provider、knowledge search 与 SOP execution 仍是后续 capability 插件，不在 HTTP transport 或 Web app 内实现。参考实现梳理和目标数据所有权见 [docs/architecture.md](docs/architecture.md)。

## 安装和启动

当 HTTP app 及其两个 `@acx` 依赖已经发布到你的 registry 后：

```sh
dsh plugin --profile acx-agent-http add @acx/dsh-agent-http-app@0.1.0

cd "${DSH_HOME:-$HOME/.dsh}/profiles/acx-agent-http"
pnpm pkg set dsh.profile.patchReload=startup

export ACX_AGENT_HTTP_TOKEN='至少 32 个 UTF-8 字节的随机值'
export DEEPSEEK_API_KEY='你的模型 API key'

dsh --profile acx-agent-http \
  --host 0.0.0.0 \
  --port 8080 \
  --database /var/lib/dsh/sessions.db
```

本地 tarball 尚未发布到 registry 时，先把 runtime 和 HTTP server 作为 profile 的直接依赖安装，再把它们的同版本 `file:` overrides 合并到 profile 的 `pnpm-workspace.yaml`，最后安装 app；否则 pnpm 会尝试从 registry 解析 app 的内部依赖。完整示例见 [内部 Git 发布流程](docs/releasing.md)：

```sh
dsh plugin --profile acx-agent-http add \
  /tmp/acx-packages/acx-dsh-agent-runtime-0.1.0.tgz \
  /tmp/acx-packages/acx-dsh-agent-http-server-0.1.0.tgz
dsh plugin --profile acx-agent-http add \
  /tmp/acx-packages/acx-dsh-agent-http-app-0.1.0.tgz
```

`patchReload=startup` 是这个长期运行 profile 的必要安装步骤：DSH `0.1.2-alpha.2` 会把未知的自定义 profile 初始化为 `live`，而本 runtime 只在进程启动时装载部署配置。容器镜像已经在构建阶段固定该值。

`--database` 必须是绝对路径。跨容器部署显式监听 `0.0.0.0`；不要在没有 TLS、Service Mesh 或 mTLS 时把端口直接暴露到不可信网络。

## HTTP API

健康检查不要求鉴权：

```http
GET /healthz
```

启动一个 turn：

```http
POST /v1/agent/turns
Authorization: Bearer <ACX_AGENT_HTTP_TOKEN>
Content-Type: application/json
Accept: text/event-stream

{
  "requestId": "req-01932",
  "sessionId": "1987654321098765432",
  "message": "用户的问题"
}
```

`sessionId` 是 Go 控制面创建并保存的 opaque ID，允许 1–128 个 ASCII 字母、数字、点、下划线、冒号或连字符，并且必须以字母或数字开头；数字雪花 ID 和 UUID 都可直接使用。`requestId` 只用于链路关联，不提供持久幂等保证。一个 session 同时只允许一个 active turn。

成功流只暴露稳定的外部事件，不转发 DSH 原始事件或 reasoning：

```text
event: turn.accepted
data: {"requestId":"req-01932","sessionId":"...","turnId":1}

event: assistant.delta
data: {"text":"您好"}

event: turn.completed
data: {"reason":"completed"}
```

模型、取消或持久化失败会以唯一的 `turn.failed` 结束已经打开的 SSE。收到 `turn.completed` 表示对应 session 事件已经通过 SQLite flush checkpoint。

## 容器运行

```sh
docker build -t acx-harness/agent-http:0.1.0 .
docker compose -f deploy/docker-compose.example.yml up
```

Compose 示例不发布 `8080` 到宿主，只让 Go 控制面和 TS runtime 通过内部网络通信。Compose Secret 是文件；entrypoint 通过 `ACX_AGENT_HTTP_TOKEN_FILE` 读取它，不会把 token 烘焙进镜像或 profile。

## 持久化与扩容限制

第一版只支持单副本。进程内 session lease 无法协调多个 runtime 副本，共享 SQLite 也不是分布式锁；水平扩容前需要 session 固定路由或分布式 lease provider。

SQLite provider 和 DSH 当前都是预发布版本。升级前备份数据库卷，在 staging 中用同一数据库执行停止、升级、恢复、续写验证，并精确固定 DSH 与 ACX 包版本。

后续 SOP、知识检索、工单和人工转接应分别实现为命名明确的 ACX capability/provider/tool 包，不要塞进 HTTP transport。
