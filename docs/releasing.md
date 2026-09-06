# 内部 Git 发布流程

ACX Harness 使用内部 Git 保存源码、评审历史和 tag，并把每个 tag 对应的预构建 npm tarball 作为发布资产。运行环境通过 `dsh plugin add <tarball>` 安装这些资产，不从 Git checkout 直接加载 TypeScript 源码，也不需要重新拉取或构建官方 DSH 仓库。

## 发布单元

每个 tag 生成四个 lockstep 版本的包：

- `@acx/dsh-agent-runtime`；
- `@acx/dsh-agent-http-ingress`；
- `@acx/dsh-agent-http-app`；
- `@acx/dsh-agent-web-app`。

根 package 是私有 workspace 容器，不是可安装 bundle。直接安装 monorepo Git URL 无法选择 App，也不能稳定解析 `workspace:` 依赖，因此受支持的 Git 交付物是四个 tarball、`manifest.json` 和 `SHA256SUMS`。以后也可以把同一批包发布到内部 npm registry，package 边界不需要改变。

## 版本策略

根仓库与四个包使用相同版本：

```sh
pnpm version:set 0.1.1
pnpm test
pnpm typecheck
pnpm lint
```

源码中的内部依赖必须使用 `workspace:*`。`pnpm pack` 会将其转换成当前精确版本；发布脚本会拒绝版本不一致、宽范围内部依赖，以及与版本不一致的 `ACX_RELEASE_TAG`。

业务后台中的 Persona、知识库和 Task SOP 不属于 npm 发布版本。runtime 会在每个新 turn 读取当前配置，后台修改无需重新发布 Harness 包。

## 本地发布演练

```sh
corepack enable
corepack prepare pnpm@11.7.0 --activate
pnpm install --frozen-lockfile
pnpm release
```

`pnpm release` 依次执行测试、类型检查、lint、构建、`publint`、进程 E2E、打包、哈希校验和最终 tarball profile 安装测试。只重新生成并验证资产时运行：

```sh
pnpm release:pack
pnpm release:verify
```

两个命令需要 POSIX `tar`。`release:verify` 会使用临时空 pnpm store 安装最终产物，并阻断 `@acx` scope 的 registry 回退，因此验证环境仍需访问官方 DSH 与第三方依赖所在的 npm registry。

## DSH 依赖锁定

`deploy/runtime-package.json` 固定容器使用的 `@deepseek-ai/dsh` 版本，`deploy/runtime-pnpm-lock.yaml` 固定完整外部依赖。`deploy/runtime-pnpm-workspace.yaml` 与 `deploy/profile-pnpm-workspace.yaml` 将整个官方 DSH package family 固定到同一版本。

修改根 lock、DSH 版本或部署 manifest 后运行：

```sh
node scripts/release-refresh-runtime-lock.mjs
```

该命令先同步两份 workspace override，再重新生成 runtime lock。发布门禁会校验根 lock、runtime lock 和两份 override 集。容器镜像仍应按不可变 image digest 部署和回滚。

## CI tag job

```sh
corepack enable
corepack prepare pnpm@11.7.0 --activate
pnpm install --frozen-lockfile

ACX_RELEASE_TAG="$CI_COMMIT_TAG" \
ACX_RELEASE_REQUIRE_CLEAN=1 \
pnpm release
```

上传整个 `artifacts/acx-harness-<version>/`。正式产物的 `manifest.json` 必须记录匹配当前 tag 的 commit，并且 `dirty=false`。

## 从 release assets 安装 HTTP profile

下载同一 tag 的完整目录并校验：

```sh
cd /opt/acx-releases/acx-harness-0.1.0
sha256sum -c SHA256SUMS
```

第一次安装前，以同一 tag 的 `deploy/profile-pnpm-workspace.yaml` 创建 profile workspace，并把两个 ACX override 改成已校验 tarball 的绝对路径：

```yaml
overrides:
  '@acx/dsh-agent-runtime': file:/opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-runtime-0.1.0.tgz
  '@acx/dsh-agent-http-ingress': file:/opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-http-ingress-0.1.0.tgz
  # 保留模板中的全部 @deepseek-ai/dsh* overrides
```

依次安装底层插件和 app bundle：

```sh
dsh plugin --profile acx-agent-http add \
  /opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-runtime-0.1.0.tgz \
  /opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-http-ingress-0.1.0.tgz
dsh plugin --profile acx-agent-http add \
  /opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-http-app-0.1.0.tgz
cd "${DSH_HOME:-$HOME/.dsh}/profiles/acx-agent-http"
pnpm pkg set dsh.profile.patchReload=startup
```

发布到 registry 后只需安装 HTTP app，依赖由包管理器解析。

## 从 release assets 安装 Web profile

Web app 只依赖 runtime。将 runtime override 指向同一版本 tarball后执行：

```sh
dsh plugin --profile web add \
  /opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-runtime-0.1.0.tgz
dsh plugin --profile web add \
  /opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-web-app-0.1.0.tgz
dsh --profile web --no-open
```

`manifest.json` 的 `profiles` 字段记录两种 profile 的安装顺序。只有两个 App 包进入 bundle layer；runtime 与 ingress 是普通 Cordis 插件。

## 回滚

回滚必须下载并校验上一个 tag 的完整产物，四个 ACX 包不能混装不同版本。HTTP profile 替换前停止进程，并将 SQLite 数据库与 `<database>.bindings` 目录作为同一恢复单元备份。恢复旧包和持久状态后执行健康检查、session resume 与续写验证。

DSH 与 ACX 仍处于预发布阶段，不承诺新格式状态能被旧版本读取；生产升级和回滚必须先在 staging 使用同一份数据库与 sidecar 演练。
