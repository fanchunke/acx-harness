# TS 只读 Task SOP

当前实现将可信的本轮任务目录接到 DSH 官方 AgentLoop，支持发现、激活、切换、退出和知识范围收紧。它只提供对话指导和知识检索，不执行任务中声明的业务 action。代码和回归源码已编写，尚未运行行为测试或真实联调。

## 启用与数据来源

在 `@acx/dsh-agent-runtime/agent` 配置中同时设置：

```yaml
knowledgeSearchEnabled: true
taskSopEnabled: true
```

`taskSopEnabled` 默认关闭，开启时必须同时开启知识能力。HTTP bundle 在配置 ACX backend 时开启这两项；standalone/Web preset 保持关闭。

目录只读取 `AcxAgentBackend.resolveTurnContext()` 返回的 `AcxTurnContext.taskSops`。模型不能提交任务指令、知识库范围或身份来创建任务。现有 gRPC adapter 仍返回空目录，真实 Task 资产的授权、版本和数据接口待后续适配；本批未修改 Go 或 proto，也未增加另一套 catalog 服务。

目录准入规则：

- 只开放 `enabled: true`、`actions: []` 且未设置 `selectionPolicy` 的任务。带条件的任务（包括空策略对象）和带 action 的任务不会出现在可选目录中，也不能直接按 ID 激活。
- 目录最多 32 项，ID 唯一；ID/name 最多 128、whenToUse 最多 1,000、instructions 最多 16,000 个 Unicode code points，字段必须非空。App 和单任务知识范围分别最多 1,000 项。
- 目录和指令复制为本轮冻结快照；发现结果仅含 id/name/whenToUse。无关后端字段、指令和授权信息不进入发现输出。

## 工具与生效时机

| 工具 | 输入 | 行为 |
| --- | --- | --- |
| `task_list` | `{}` | 返回可选任务摘要与当前生效的 activeTaskId，不改变选择。 |
| `task_activate` | `{ "taskId": "…" }` | 提议选择当前目录中的任务，成功结果提交后等待下一模型请求生效。 |
| `task_exit` | `{}` | 提议退出任务，按相同提交和生效规则恢复 App 范围。 |

任务切换使用原生模型工具调用。工具执行体只创建候选，必须收到对应 step、callId、调用事件序号和候选 metadata 均匹配的成功 append `tool/result` 才确认选择。失败、取消、来源不符、内容替换和重复结果不能确认选择；PTC/嵌套调用不承担任务切换。

下一次带运行 signal 的 system-prompt assembly 才注入指令并切换权限。注入复用 Persona 的变量插值方式，指令中的 `{{…}}` 保持字面内容。诊断组装不读取任务授权或恢复选择。

选择待提交、或已提交但尚未进入下一步骤时，后续工具调用被拒绝。已生效的 SOP 只允许 `knowledge_search`、`finalize_response` 及三个任务工具；同时过滤模型看到的工具列表，并通过 DSH 的执行 guard 拒绝绕过展示的调用。退出在下一步骤生效后恢复宿主原有工具；本模块不新增业务 action 工具。

同一步中先检索、后激活时，前一次检索仍使用旧范围；这不是对整批工具的预扫描。切换之后的检索/最终回答必须等待下一模型请求。

## 知识与最终回答

有效知识范围为“本轮启用的 App 知识库 ∩ 当前 SOP 的 knowledgeBaseIds”；空任务范围表示无可检索知识库，沿用 runtime 的本地空范围短路，不回退到搜索全 App。

任务真正变化时清空已见来源与检索状态，要求新范围重新检索。证据 registry 与 K 编号仍保留，避免旧 K1 被重新指向另一段内容；模型请求/检索预算不重置。旧步骤、旧范围或来源事件不匹配的迟到结果不能恢复可引用状态。最终回答继续经过既有来源、正文引用和持久化门禁。

SOP 指令不算知识证据：没有本轮知识引用时，不能仅凭任务指令生成事实答案。澄清、社交和失败限制回复仍遵守原有 finalizer 规则。

## 跨轮与边界

同一个缓存 Agent 只保留任务 ID 和内容指纹作为续办提示，并绑定 tenant/App/user/channel。新 turn 重新读取并准入目录；任务被删除、禁用、增加条件/action，或指令/说明/知识范围内容变化时清除选择，需重新激活。指纹不是业务版本号，`resolvedAt` 也不是 revision。

Agent 被释放或进程重启后不从历史工具消息恢复选择；新 Agent 必须重新选择。任务历史、跨实例恢复和业务状态权威仍待相应协议决策。本实现不保存长期授权，也不将任务选择当作业务操作收据。

三个任务工具可通过 `tool.progress` 展示调用/结果阶段；`completed` 不代表指令已在当前请求生效，也不代表业务 action 成功。具体传输语义见 [HTTP ingress](../packages/transport/agent-http-ingress/README.md)。
