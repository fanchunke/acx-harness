# @acx/dsh-agent-runtime

`@acx/dsh-agent-runtime` is the ACX behavior layer on top of the official DeepSeek Harness Agent and AgentLoop. It does not implement another loop or a workflow engine. The package resolves a fresh immutable `AcxTurnContext` for each user turn and keeps that context fixed across the turn's model and tool steps.

The package contains the three roles that currently evolve together: the provider-neutral runtime service, the ACX Studio gRPC adapter, and the model-facing Agent contribution. Keeping them in one publication artifact avoids separate configuration, provider, and tool packages while preserving Cordis plugin boundaries through subpath exports.

## Plugin entries

```yaml
- name: '@acx/dsh-agent-runtime'
- name: '@acx/dsh-agent-runtime/backend-grpc'
  config:
    grpcTarget: 'acx-studio-server:9800'
    transportSecurity: plaintext
- name: '@acx/dsh-agent-runtime/preset-root'
```

The `acx-customer-support` Agent preset mounts `@acx/dsh-agent-runtime/agent` with `knowledgeSearchEnabled: false`, so a standalone Agent exposes only its fallback Persona. A backend-enabled profile explicitly sets `knowledgeSearchEnabled: true`; the knowledge prompt and tool follow the `acxAgentBackend` Cordis service lifecycle instead of relying on loader row order. If the service is still unavailable when the first Agent step starts, the turn fails instead of silently running without the configured capability. Model arguments contain only `query`; tenant, App, enabled knowledge-base IDs, caller metadata, and delegated authorization come from the active turn.

The gRPC adapter calls the existing App, Persona, dataset, and chunk-retrieval methods. It never caches backend configuration across turns. `resolvedAt` is diagnostic timing only and is not a configuration version or release identifier.

## Task SOP status

With `taskSopEnabled: true` and `knowledgeSearchEnabled: true`, the Agent exposes `task_list`, `task_activate`, and `task_exit` over the trusted turn's `taskSops`. A successful matching tool result commits a selection; its instructions and knowledge scope take effect in the next model request. Only enabled tasks without actions or selection policies are admitted. Active tasks allow the three task tools, knowledge search, and finalization; both schema visibility and execution guards enforce this read-only scope.

Knowledge search uses the intersection of the App and task scopes. Changing tasks clears visible evidence and search status while preserving citation identities and turn budgets. Cached Agents revalidate the selected task against each new turn's catalog; changed or unavailable tasks require reselection. Disposal/restart does not restore a selection from history.

The gRPC adapter still returns an empty `taskSops` collection because its current APIs do not supply the required catalog. It does not convert FAQ/Intent records or execute database-provided code. Trusted catalog integration, conditional tasks, durable task state, and action executors remain pending. See [read-only Task SOP behavior](../../../docs/task-sop.md).

## Persona and final responses

The runtime binds the claimed inbox message to its exact turn and resolves backend context in the awaited `system-prompt/assemble` hook, before the first model request. It injects Persona through an assembly variable and reuses the context for that turn. DSH records the effective system prompt and tools in `request/header`; credentials remain outside model history.

Backend-enabled Agents expose `knowledge_search` and `finalize_response`. Evidence IDs are stable within a turn; finalization accepts only sources visible before the current model request. Factual answers require inline `[[cite:K1]]` markers. Clarifications and social replies need no search, while limitation replies require an empty or failed search. Citation anchors count Unicode code points after marker removal. Defaults allow eight model requests and six searches per turn.

Code spans with matching backtick widths, fenced code blocks, and backslash-escaped citation markers remain literal Markdown and do not count as evidence citations. Inline spans may cross ordinary line breaks, but not blank lines or fences. The returned answer preserves Markdown; anchor offsets refer to that returned string, including formatting characters, rather than rendered HTML. This is a bounded syntax rule, not a full Markdown parser: HTML, link destinations, indented code, and nested list/blockquote fences have no special exemption.

Missing or invalid delegated authorization and gRPC `UNAUTHENTICATED` / `PERMISSION_DENIED` become `KNOWLEDGE_ACCESS_DENIED`; service failures remain `KNOWLEDGE_BACKEND_FAILURE`. The evidence summary uses `nonempty > denied > unavailable > empty > not_searched`, so a later empty result or outage cannot erase a permission denial. Earlier successfully delivered evidence remains available within the turn. Finalization still uses only tool results visible before the current model request, not evidence registered by unfinished tools. Individual search outcomes stay in the turn registry; the public result contains the aggregate status.

Only a successful final tool result commits the response. The HTTP ingress publishes that result after persistence succeeds, including citations and token usage when known. Raw document URLs and file IDs are excluded; Go source-access projection remains pending.

## Known limitations

These additions have not yet undergone runtime tests or live integration. Real Task catalog integration, action executors, per-App model routing, and channel authorization bridging remain pending. The Web bundle remains standalone until it supplies a trusted tenant/App binding and delegated backend authorization. See the [architecture](../../../docs/architecture.md) for the current runtime, transport, and integration boundaries.

The generated client contains only `AppService.GetApp`, `PersonaService.GetPersona`, `KnowledgeBaseService.ListDatasets`, and `KnowledgeBaseService.RetrieveChunks`. Regenerate it from the authoritative `acx-protos` repository instead of editing `src/generated`:

```sh
ACX_PROTOS_DIR=/path/to/acx-protos pnpm generate:grpc
ACX_PROTOS_DIR=/path/to/acx-protos pnpm check:grpc
```

Generation uses committed schema inputs in a temporary directory and replaces the existing output only after success. `check:grpc` compares the generated tree and provenance without replacing it. The generated `generation.json` records the source commit, input/template hashes, tool versions, and output hashes; schema inputs and Buf configuration must have no uncommitted changes. See the [gRPC adapter baseline](../../../docs/grpc-adapter.md) for field mappings, generation requirements, and the per-RPC deadline semantics.
