# @acx/dsh-agent-runtime

`dsh-agent-runtime` is the shared ACX customer-support runtime. The main plugin registers the canonical ACX support persona and provides `ctx.acxAgentRuntime`, the single pre-publication setup entry used by HTTP and future Web activation adapters. Hosts can mount it globally or presets can mount it per agent without colliding with `dsh-system-prompt`. Later SOP, knowledge, or policy sections remain composable because this package does not claim complete-prompt mode or suppress runtime context. Mount the `./preset-root` export in a host composition when `dsh-agent-presets` should discover the package-owned `presets/` directory.

## Use this package

Preset composition:

```yaml
- name: '@acx/dsh-agent-runtime'
```

Host preset-root service:

```yaml
- name: '@acx/dsh-agent-runtime/preset-root'

- id: agent-presets
  name: '@deepseek-ai/dsh-agent-presets'
  inject: [acxAgentRuntimePresetRoot]
  config:
    default: acx-customer-support
    roots:
      - path: !!js ctx.acxAgentRuntimePresetRoot.presetRoot
        trust: system
    includeShippedRoot: false
    includeUserRoot: false
```

An ACX Studio integration registers one setup provider through `ctx.acxAgentRuntime.registerSetupProvider(...)`. The provider resolves the trusted session binding and adds session-scoped prompts and tools through the unpublished `agentCtx`; the HTTP server calls `createSetup(...)` for both create and resume. With no provider registered, the package intentionally remains a static standalone persona for local UI testing.

## Package contents

- Main plugin: canonical ACX customer-support base persona and the shared pre-publication Agent setup service.
- `./preset-root`: service exposing the installed `presets/` directory.
- `presets/acx-customer-support/`: the package-owned preset metadata and composition.
