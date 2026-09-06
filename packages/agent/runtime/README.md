# @acx/dsh-agent-runtime

`@acx/dsh-agent-runtime` is the ACX behavior layer on top of the official DeepSeek Harness Agent and AgentLoop. It does not implement another loop or a workflow engine. The package resolves a fresh immutable `AcxTurnContext` for each user turn and keeps that context fixed across the turn's model and tool steps.

The package contains the three roles that currently evolve together: the provider-neutral runtime service, the ACX backend HTTP adapter, and the model-facing Agent contribution. Keeping them in one publication artifact avoids separate configuration, provider, and tool packages while preserving Cordis plugin boundaries through subpath exports.

## Plugin entries

```yaml
- name: '@acx/dsh-agent-runtime'
- name: '@acx/dsh-agent-runtime/backend-http'
  config:
    backendBaseUrl: 'http://acx-backend:8080'
- name: '@acx/dsh-agent-runtime/preset-root'
```

The `acx-customer-support` Agent preset mounts `@acx/dsh-agent-runtime/agent` with `knowledgeSearchEnabled: false`, so a standalone Agent exposes only its fallback Persona. A backend-enabled profile explicitly sets `knowledgeSearchEnabled: true`; the knowledge prompt and tool follow the `acxAgentBackend` Cordis service lifecycle instead of relying on loader row order. If the service is still unavailable when the first Agent step starts, the turn fails instead of silently running without the configured capability. Model arguments contain only `query`; tenant, App, enabled knowledge-base IDs, caller metadata, and delegated authorization come from the active turn.

The HTTP adapter calls the existing App, Persona, dataset, and chunk-retrieval routes. It never caches backend configuration across turns. `resolvedAt` is diagnostic timing only and is not a configuration version or release identifier.

## Task SOP status

`TaskSop` describes when a task applies, its Persona-guided instructions, allowed knowledge bases, and declarative action schemas. No current Go API exposes the Python Task V2 instructions and capability bindings, so the HTTP adapter currently returns an empty `taskSops` collection. It deliberately does not convert FAQ or Intent records into Task SOPs and does not execute database-provided Python code. A trusted Task SOP catalog and action executor can implement these existing runtime types later without changing package layout or the official AgentLoop.

## Known limitations

The runtime currently resolves backend context on the first `agent/pre-step` and reuses it for subsequent steps in that turn. Dynamic Persona and Task SOP prompt activation need a model-visible, durably logged pre-turn contribution before they can replace the fallback Persona safely. The Web bundle remains standalone until it supplies a trusted tenant/App binding and delegated backend authorization.
