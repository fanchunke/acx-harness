# @acx/dsh-agent-web-app

独立的 ACX 客服 Web 应用组合。它作为纯 patch layer 安装在官方 DSH `web` profile 上，复用官方浏览器 UI、RPC gateway、CLI 和 WebServer，选择 `@acx/dsh-agent-runtime` 提供的客服 preset，并配置 SQLite 会话持久化。

这个包只依赖共享 Agent Runtime，不依赖 `@acx/dsh-agent-http-app` 或 `@acx/dsh-agent-http-server`，也不会挂载 `/v1/agent/turns`。因此 Web UI、HTTP 应用和 HTTP transport 可以分别安装、测试和发布，客服行为仍复用同一份代码。

## 本地开发

```sh
pnpm --filter @acx/dsh-agent-web-app test
pnpm --filter @acx/dsh-agent-web-app typecheck
pnpm --filter @acx/dsh-agent-web-app check:package
```

## 安装和运行

发布到 registry 后，把它单独安装到 DSH 的 `web` profile：

```sh
dsh plugin --profile web add @acx/dsh-agent-web-app@0.1.0

export DEEPSEEK_API_KEY='你的模型 API key'
dsh --profile web --no-open
```

终端会打印带一次性访问 token 的 URL。默认监听 `127.0.0.1:3080`；也可以使用官方 Web 参数，例如 `--port 8080`。

默认数据库是 `${DSH_HOME:-$HOME/.dsh}/acx-agent-web-sessions.db`。通过环境变量指定其他数据库时必须使用绝对路径，并提前创建权限安全的父目录：

```sh
export ACX_AGENT_WEB_DATABASE=/absolute/path/to/sessions.db
dsh --profile web --no-open
```

该包关闭官方 JSONL provider，只启用自己的 SQLite provider；共享 runtime 的首个 preset 是 `acx-customer-support`。后续 SOP、知识检索、工单和人工转接应作为 capability 插件由 runtime 组合，而不是放进本 Web 应用包。

## 从本地 tarball 测试

内部 Git tag 的完整打包、校验、安装和回滚流程见 [发布文档](../../../docs/releasing.md)。

```sh
pnpm --filter @acx/dsh-agent-runtime build
pnpm --filter @acx/dsh-agent-runtime pack --pack-destination /tmp/acx-packages
pnpm --filter @acx/dsh-agent-web-app pack --pack-destination /tmp/acx-packages
```

执行 `dsh plugin ... add` 前，把下面字段合并到 `${DSH_HOME:-$HOME/.dsh}/profiles/web/pnpm-workspace.yaml`，让未发布的 runtime 依赖从本地 tarball 安装：

```yaml
overrides:
  '@acx/dsh-agent-runtime': file:/tmp/acx-packages/acx-dsh-agent-runtime-0.1.0.tgz
```

然后先把 runtime tarball 安装为 profile 的直接依赖，再安装 Web app 并启动：

```sh
dsh plugin --profile web add /tmp/acx-packages/acx-dsh-agent-runtime-0.1.0.tgz
dsh plugin --profile web add /tmp/acx-packages/acx-dsh-agent-web-app-0.1.0.tgz
dsh --profile web --no-open
```

正式从 registry 安装时不需要这个 override；它只用于本地未发布依赖的 tarball 测试。
