# 内部 Git 发布流程

ACX Harness 使用内部 Git 保存源码、评审历史和版本 tag，并把每个 tag 对应的预构建 npm tarball 作为发布资产。运行环境通过 `dsh plugin add <tarball>` 安装这些资产，不从 Git checkout 直接加载 TypeScript 源码。

## 为什么不直接安装 monorepo Git URL

仓库根包是私有 workspace 容器，不是 DSH bundle；四个可发布包位于 `packages/` 的不同子目录，并且 App 包依赖同一仓库内的其他包。直接执行 `dsh plugin add git+ssh://.../acx-harness.git` 只会选择根包，不能表达需要安装哪个 App。Git 子目录安装也不能稳定解析其他 `workspace:` 依赖。

因此受支持的内部 Git 交付方式是：tag 固定源码，CI 从该 tag 生成四个 tarball、发布清单和 SHA-256 文件，再把整个产物目录上传为该 tag 的 release assets 或 CI artifacts。若以后需要一条 registry 包名完成安装，应把同一批 tarball 发布到内部 npm registry，而不是改变 DSH package 边界。

## 版本策略

根仓库和所有 `@acx/dsh-*` 包使用同一个 lockstep 版本。准备新版本时运行：

```sh
pnpm version:set 0.1.1
pnpm test
pnpm typecheck
pnpm lint
```

`version:set` 会更新根包、全部 workspace 包、ACX 包之间的精确 peer 版本以及 `pnpm-lock.yaml`。检查 diff 后再创建版本提交和 `v0.1.1` tag。发布脚本会拒绝包版本不一致、内部依赖版本不一致或 `ACX_RELEASE_TAG` 与版本不一致。

## 本地发布演练

从干净 checkout 安装锁定依赖，然后运行完整流程：

```sh
corepack enable
corepack prepare pnpm@11.7.0 --activate
pnpm install --frozen-lockfile
pnpm release
```

`pnpm release` 顺序执行单元测试、类型检查、lint、构建、`publint`、源码级进程 E2E、打包、哈希验证，以及使用最终 tarball 的 HTTP/Web profile 安装 E2E。只重新生成发布资产时可以运行：

```sh
pnpm release:pack
pnpm release:verify
```

每个有 JavaScript 入口的包都通过 `prepack` 自行构建，因此单独执行 `pnpm --filter <package> pack` 也不会发布缺少 `lib/` 的包。

## CI tag job

内部 Git 平台的 tag pipeline 使用下面的 provider-neutral 命令；把 `CI_COMMIT_TAG` 替换为平台提供的 tag 变量：

```sh
corepack enable
corepack prepare pnpm@11.7.0 --activate
pnpm install --frozen-lockfile

ACX_RELEASE_TAG="$CI_COMMIT_TAG" \
ACX_RELEASE_REQUIRE_CLEAN=1 \
pnpm release
```

上传 `artifacts/acx-harness-<version>/` 整个目录。目录包含：

- 四个独立 `.tgz`；
- `manifest.json`，记录版本、Git tag、commit、包角色、文件大小、SHA-256 和每个 profile 的安装顺序；
- `SHA256SUMS`，供部署环境独立校验下载内容。

正式 tag 产物的 `manifest.json` 必须满足 `source.tag` 非空、`source.commit` 等于 tag commit、`source.dirty` 为 `false`。不要上传本地 dirty tree 生成的演练产物。

## 从 Git release assets 安装 HTTP profile

下载同一 tag 的完整产物目录并先验证哈希：

```sh
cd /opt/acx-releases/acx-harness-0.1.0
sha256sum -c SHA256SUMS
```

macOS 可以使用 `shasum -a 256 -c SHA256SUMS`。先把普通插件安装为 profile 的直接依赖：

```sh
dsh plugin --profile acx-agent-http add \
  /opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-runtime-0.1.0.tgz \
  /opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-http-server-0.1.0.tgz
```

把下面的 `overrides` 合并到 `${DSH_HOME:-$HOME/.dsh}/profiles/acx-agent-http/pnpm-workspace.yaml`。路径必须指向本次下载的同一版本资产：

```yaml
overrides:
  '@acx/dsh-agent-runtime': file:/opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-runtime-0.1.0.tgz
  '@acx/dsh-agent-http-server': file:/opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-http-server-0.1.0.tgz
```

然后安装表层 bundle 并固定 profile reload 策略：

```sh
dsh plugin --profile acx-agent-http add \
  /opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-http-app-0.1.0.tgz
cd "${DSH_HOME:-$HOME/.dsh}/profiles/acx-agent-http"
pnpm pkg set dsh.profile.patchReload=startup
```

## 从 Git release assets 安装 Web profile

先安装共享 runtime：

```sh
dsh plugin --profile web add \
  /opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-runtime-0.1.0.tgz
```

把 runtime 的同版本 `file:` override 合并到 `${DSH_HOME:-$HOME/.dsh}/profiles/web/pnpm-workspace.yaml`，再安装 Web bundle：

```sh
dsh plugin --profile web add \
  /opt/acx-releases/acx-harness-0.1.0/acx-dsh-agent-web-app-0.1.0.tgz
dsh --profile web --no-open
```

安装顺序也记录在 `manifest.json` 的 `profiles` 字段中。普通 runtime/server 包不会加入 bundle layer；只有 HTTP/Web App 会被 `dsh plugin` 加入 `dsh.profile.bundles`。

## 回滚

回滚时下载并校验上一个 tag 的完整产物目录，用其中所有 ACX tarball 同步替换当前版本，不能混装不同 tag。HTTP profile 在替换前停止进程并备份 SQLite 数据库；重新安装旧 bundle 后启动同一数据库，执行健康检查和 session resume 验证。DSH 与 ACX 仍处于预发布阶段，不承诺新格式数据可以被旧版本读取，因此生产升级必须先在 staging 做同库停止、升级、恢复和续写演练。
