# @acx/dsh-agent-web-app

独立的 ACX Agent Web 应用 bundle。它作为纯 patch layer 安装到官方 DSH `web` profile，复用官方浏览器 UI、RPC gateway、CLI 和 WebServer，只组合共享 Agent Runtime、ACX preset 和独立的 SQLite session persistence。

该包只依赖 `@acx/dsh-agent-runtime`，不依赖 HTTP app 或 HTTP ingress，也不会挂载 `/v1/agent/turns`。因此 Web UI 与跨容器 HTTP runtime 可以分别安装、测试和发布，而 Persona、Knowledge Search 与只读 Task SOP 行为由同一份 runtime 代码承载。当前 Web preset 未启用知识检索或 SOP，需先提供可信的 App/用户绑定。

当前 Web profile 还没有可信的 tenant/app/user binding adapter，因此不挂载 ACX Studio gRPC adapter。它适合独立验证 UI、preset、静态 Persona 和官方 AgentLoop；后续增加 Web binding 时应调用 runtime 的同一 setup service，不在 Web bundle 中复制知识或 SOP 实现。

## 本地开发

```sh
pnpm --filter @acx/dsh-agent-web-app test
pnpm --filter @acx/dsh-agent-web-app typecheck
pnpm --filter @acx/dsh-agent-web-app check:package
```

## 安装和运行

```sh
dsh plugin --profile web add @acx/dsh-agent-web-app@0.1.0

export DEEPSEEK_API_KEY='your model API key'
dsh --profile web --no-open
```

终端会输出带一次性访问 token 的 URL。默认数据库是 `${DSH_HOME:-$HOME/.dsh}/acx-agent-web-sessions.db`；也可以通过 `ACX_AGENT_WEB_DATABASE` 指定绝对路径。

## 从本地 tarball 安装

未发布包需要在 profile 的 `pnpm-workspace.yaml` 中把 `@acx/dsh-agent-runtime` override 指向同一版本 tarball，然后依次安装：

```sh
dsh plugin --profile web add \
  /tmp/acx-packages/acx-dsh-agent-runtime-0.1.0.tgz
dsh plugin --profile web add \
  /tmp/acx-packages/acx-dsh-agent-web-app-0.1.0.tgz
dsh --profile web --no-open
```

完整流程见[发布文档](../../../docs/releasing.md)。
