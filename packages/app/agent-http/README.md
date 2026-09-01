# @acx/dsh-agent-http-app

独立的 ACX Agent HTTP DSH 应用 bundle。

安装该包会为 profile 增加：

- 必填的绝对 SQLite 数据库路径；
- 监听地址和端口 CLI；
- SQLite session persistence；
- `@acx/dsh-agent-runtime` 提供的共享客服 Agent 行为；
- DSH WebServer；
- `@acx/dsh-agent-http-server`；
- 默认 `deepseek-official/deepseek-v4-flash` 模型；
- 禁用 shell、filesystem、workflow、web 和 subagent 等客服 runtime 默认不需要的工具栈。

它不提供自己的 executable。支持的启动方式是：

```sh
dsh plugin --profile acx-agent-http add @acx/dsh-agent-http-app@0.1.0
cd "${DSH_HOME:-$HOME/.dsh}/profiles/acx-agent-http"
pnpm pkg set dsh.profile.patchReload=startup

dsh --profile acx-agent-http \
  --host 0.0.0.0 \
  --port 8080 \
  --database /var/lib/dsh/sessions.db
```

如果三个 ACX 包还是本地 tarball，先把 runtime 和 HTTP server 安装为 profile 的直接依赖，把二者的同版本 `file:` overrides 合并到 profile 的 `pnpm-workspace.yaml`，再安装 app。已发布到 registry 后只需安装 app；完整内部 Git 产物流程见 [发布文档](../../../docs/releasing.md)：

```sh
dsh plugin --profile acx-agent-http add \
  /tmp/acx-packages/acx-dsh-agent-runtime-0.1.0.tgz \
  /tmp/acx-packages/acx-dsh-agent-http-server-0.1.0.tgz
dsh plugin --profile acx-agent-http add \
  /tmp/acx-packages/acx-dsh-agent-http-app-0.1.0.tgz
```

固定 `dsh.profile.patchReload=startup` 是必需步骤；DSH 对未知自定义 profile 的默认值是 `live`，不适合这个长期运行的服务 profile。

Bearer token 只能通过 `ACX_AGENT_HTTP_TOKEN` credential 注入，不提供 token CLI 参数。

该 app 只负责服务入口和部署组合。客服 persona、preset 以及后续 SOP/知识能力属于 `@acx/dsh-agent-runtime`，HTTP/SSE 协议属于 `@acx/dsh-agent-http-server`；修改 Web app 不会改变这条服务链路。
