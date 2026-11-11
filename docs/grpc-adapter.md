# gRPC 适配与生成基线

当前适配器只调用四个既有 RPC，领域类型与生成类型的转换集中在 [backend-grpc.ts](../packages/agent/runtime/src/backend-grpc.ts)。它复用进程级 channel，每 turn 重新获取配置，不缓存后端配置；`resolvedAt` 是解析时间，不是配置版本。本文不代表真实后端授权或问答链路已经验收。

## 四个 RPC 的映射

所有 protobuf `uint64` ID 保持十进制字符串，不转换为 JavaScript number。请求使用本轮 delegated Bearer 凭证作为 gRPC authorization metadata。

| RPC | 请求来源 | 返回映射与约束 |
| --- | --- | --- |
| `AppService.GetApp` | 可信 binding 的 `appId` → `id` | 校验返回 ID 一致、`status === 1`、name 非空；映射 name、description、timezone、conversationMode。领域 `tenantId` 来自 binding，返回 App 本身不证明租户归属。 |
| `PersonaService.GetPersona` | 同一 `appId` → `app_id` | 校验 app_id；映射 name、description、tone、responsibilities、handover_conditions。history_user_turns 只接受 0–20，0/未设置不写入领域值。 |
| `KnowledgeBaseService.ListDatasets` | `app_id`、累计 offset、pageSize；keyword 为空，is_enabled 不设置 | 获取启用与停用项，校验每项 app_id、ID 和 name；映射 enabled、标签组、起止时间、每日时间窗和星期范围。工具随后仅使用本轮启用项的 ID。 |
| `KnowledgeBaseService.RetrieveChunks` | 模型提供 query；limit/minScore 来自工具配置；dataset_ids、user_metadata、app_timezone 来自可信 turn context | 映射 chunk/document/dataset ID、documentName、text、score；拒绝超量结果、重复 chunk ID、非法 ID、范围外 dataset 及低于请求阈值或超出 0–1 的分数。 |

`RetrieveChunks` 的空 dataset_ids 在后端表示搜索全部活跃数据集，因此 TS 的空 allowlist 必须本地返回空结果，不能发送空范围 RPC。真实标签与时间过滤由后端执行；TS 传递过滤上下文，不把参数传递本身当作后端正确过滤的证据。

## 未接入字段与信任边界

- App annotations、审计时间等字段未进入领域上下文。`conversationMode` 仅映射其值，不由该 adapter 实现产品运行时切换。
- Persona avatar、greeting、`model_config` 未接入；当前 profile 的模型配置仍独立存在。history_user_turns 的映射不代表 Go/DSH 历史权威和迁移策略已经确定。
- Dataset embedding/rerank 配置、chunk strategy、version_hash 等字段未转化成 TS 执行能力；检索和索引仍由后端承担。
- 检索 adapter 接收原始 documentUrl/documentFileId，但 [模型证据投影](../packages/agent/runtime/src/agent.ts) 清空这些字段，最终引用不发布它们。产品侧来源访问权限投影仍待后续适配。
- `taskSops` 当前为空；不将 FAQ/Intent 或 Task 配置转换成可执行 SOP/action。

ingress 服务凭证与 delegated ACX 凭证用途独立。模型不能选择 tenant/App、知识库范围或 authorization。后端仍须验证 delegated 凭证及其实际访问权限；把可信 binding 的 tenantId 放入领域对象不能替代后端租户授权。

缺失/非法本地 Bearer 凭证，以及检索返回的 `UNAUTHENTICATED` / `PERMISSION_DENIED`，归为 `KNOWLEDGE_ACCESS_DENIED`；检索服务失败归为 `KNOWLEDGE_BACKEND_FAILURE`，越界来源归为 `KNOWLEDGE_SCOPE_VIOLATION`。gRPC 错误仅保留安全的操作名和状态，不携带远端详情、metadata 或同步启动异常的原始 cause。

## deadline、取消与分页

`timeoutMs` 默认 5,000 毫秒，设置为每个 unary RPC 的 gRPC deadline；每一页使用新的 deadline，不是整个配置解析的统一时限。适配器不自动重试。接收消息上限默认 1 MiB，传输可选 plaintext/TLS；连接目标为 DNS hostname 加端口。

已取消的 signal 不启动 RPC；进行中的调用随 signal 请求取消。GetApp、GetPersona 和分页获取并行进行，其中一个请求失败时取消其余请求。外层 turn deadline 与 HTTP 断连/持久化收尾由 [ingress](../packages/transport/agent-http-ingress/README.md) 管理，不能将 RPC 取消视作业务副作用已撤销。

ListDatasets 默认每页 100 项（允许 1–100）、最多 1,000 项。拒绝负数/非整数 total、total 超出 maxItems、分页中 total 改变、页面超出请求大小或报告总数、未到 total 却返回空页，以及跨页重复 ID。列表完整读取后才生成本轮不可变上下文。

## 生成与核对

在仓库根目录运行：

```sh
ACX_PROTOS_DIR=/path/to/acx-protos pnpm --filter @acx/dsh-agent-runtime generate:grpc
ACX_PROTOS_DIR=/path/to/acx-protos pnpm --filter @acx/dsh-agent-runtime check:grpc
```

生成输入取自 `acx-protos`，不修改该仓库。脚本拒绝 Git 检测到的相关 `.proto`、`buf.yaml`、`buf.lock` 改动，只从指定提交归档已跟踪输入；忽略文件不会进入生成。仅修改 CONTEXT.md 等非输入文件不会改变 schema 输入基线。

生成使用本包安装的 ts-proto 插件，在临时目录内执行 clean 和生成；生成后再次确认源仓输入状态与 HEAD，成功后才替换 TS 输出。替换失败时尝试恢复旧目录；恢复也失败时保留备份并报告路径。check 比较全部文件和来源记录，不替换现有生成物；缺失、额外或内容不一致的文件均报差异。生成与 check 共用锁，遇到遗留锁应先检查其状态再人工处理。

[生成记录](../packages/agent/runtime/src/generated/generation.json)包含 `source.commit`、实际归档输入的内容摘要 `source.inputSha256`、`tools.buf` / `tools.tsProto`、`templateSha256` 以及按相对路径记录的 TypeScript `outputs` 哈希。来源 commit、工具或模板变化也会使 check 报差异。此记录描述对应一次生成的输入和输出，不能倒推为此前未记录生成物的历史来源证明。四个 RPC 的生成范围与参数见 [buf.gen.yaml](../packages/agent/runtime/buf.gen.yaml)；生成文件不可手改。

当前生成基线使用 Buf 1.61.0、ts-proto 2.12.1 和 proto commit `4ffe6da70d871529ee8d09f5e7efb8ea9275c5f0`。15 个 TypeScript 生成文件及来源记录已通过 `check:grpc` 比较；生成头的 protoc 版本为 `unknown`。这确认当前输出可由记录的输入生成，不代表真实 RPC 行为已经验证。
