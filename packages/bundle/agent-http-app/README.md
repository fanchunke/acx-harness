# @acx/dsh-agent-http-app

独立的 ACX Agent HTTP DSH 应用 bundle。它只负责 profile 组合，不实现 AgentLoop，也不提供自己的 executable。

安装该包会挂载：

- `@acx/dsh-agent-runtime`，统一提供 Persona、`knowledge_search`，并承载后续 Task SOP Agent 行为；
- 设置 `ACX_BACKEND_BASE_URL` 时启用的 `@acx/dsh-agent-runtime/backend-http`；
- `@acx/dsh-agent-http-ingress`，提供 Bearer 鉴权的 `/v1/agent/turns` 与 SSE；
- DSH WebServer 和 SQLite session persistence；
- 必填的数据库路径，以及从该路径派生的 session identity sidecar；
- 默认 `deepseek-official/deepseek-v4-flash` 模型。

该 bundle 会禁用 shell、filesystem、workflow、web 和 subagent 等客服 Agent 默认不需要的工具栈。模型循环继续由官方 DSH AgentLoop 提供。

## 安装和启动

发布到 registry 后，只需安装 app；它声明的 runtime 和 ingress 会由包管理器安装：

```sh
dsh plugin --profile acx-agent-http add @acx/dsh-agent-http-app@0.1.0
cd "${DSH_HOME:-$HOME/.dsh}/profiles/acx-agent-http"
pnpm pkg set dsh.profile.patchReload=startup

dsh --profile acx-agent-http \
  --host 0.0.0.0 \
  --port 8080 \
  --database /var/lib/dsh/sessions.db
```

`patchReload=startup` 是长期运行的自定义 profile 所需配置。app 会把 sidecar 目录派生为 `<database>.bindings`；数据库和该目录必须位于同一持久卷，并作为一个单元备份、恢复。SQLite 中已有 session 但缺少对应 sidecar 时，ingress 会拒绝恢复该 session。

## 后端与凭证

`ACX_AGENT_HTTP_TOKEN` 保护 Go 到 TS 的 HTTP ingress，不提供 token CLI 参数。可以由容器入口通过 `ACX_AGENT_HTTP_TOKEN_FILE` 注入。

设置下面的环境变量后，runtime 会在每个用户 turn 的第一个 `agent/pre-step` 读取当前 App、Persona 和知识范围；一个 turn 内固定同一份结果，下一个 turn 重新读取，因此已接入的后台修改不需要发布配置版本。Task SOP catalog 尚未接入：

```sh
export ACX_BACKEND_BASE_URL=http://go-control-plane:8080
```

Go facade 还必须通过 `X-ACX-Delegated-Authorization` 传递当前请求的短期 ACX JWT：

```text
X-ACX-Delegated-Authorization: Bearer <current ACX JWT>
```

服务级 token 和 delegated JWT 用途不同，不能复用。没有设置 `ACX_BACKEND_BASE_URL` 时 bundle 仍可单独运行，用于验证静态 Persona 和基础 Agent 生命周期。

当前可用的动态 Agent capability 是 Knowledge Search。Backend Persona 已进入 turn context，但模型仍使用静态 fallback Persona；动态 Persona 注入需要先具备可持久重建的模型输入机制。Task SOP 只完成领域类型，backend 暂时返回空 catalog；激活、prompt/tool 门控与 action executor 后续实现。

当前示例假定 Go 与 TS 位于同一个 private container network。跨主机或跨不可信网络部署时，必须由基础设施增加 HTTPS 或 mTLS。

## 从本地 tarball 安装

第一次安装前，以 `deploy/profile-pnpm-workspace.yaml` 创建 profile workspace，并把两个 `@acx` override 指向同一版本的本地 tarball。随后先安装 runtime 与 ingress，再安装 app：

```sh
dsh plugin --profile acx-agent-http add \
  /tmp/acx-packages/acx-dsh-agent-runtime-0.1.0.tgz \
  /tmp/acx-packages/acx-dsh-agent-http-ingress-0.1.0.tgz
dsh plugin --profile acx-agent-http add \
  /tmp/acx-packages/acx-dsh-agent-http-app-0.1.0.tgz
```

完整的内部 Git 产物、校验与回滚流程见[发布文档](../../../docs/releasing.md)。HTTP 与 Web bundle 独立安装，二者只复用 Agent Runtime，不互相依赖。
