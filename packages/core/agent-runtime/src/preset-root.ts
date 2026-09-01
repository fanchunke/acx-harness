/**
 * Service exposing the package-owned preset directory for host compositions.
 * @module @acx/dsh-agent-runtime/preset-root
 */

import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'

/** Stable Cordis plugin name. */
export const name = 'acx-agent-runtime-preset-root'

/** Service carrying the package-owned preset root path. */
export const ACX_AGENT_RUNTIME_PRESET_ROOT_SERVICE = 'acxAgentRuntimePresetRoot'

/** Immutable package resources consumed by host preset configuration. */
export interface AgentRuntimePresetRootResources {
  /** Absolute directory scanned by the DSH agent preset roster. */
  presetRoot: string
}

/** Absolute preset root beside both source and built entry points. */
export const PRESET_ROOT = fileURLToPath(new URL('../presets/', import.meta.url))

/**
 * Publish the package-owned preset root for host compositions.
 * @param ctx - Cordis context that owns the service row.
 */
export function apply(ctx: Context): void {
  ctx.provide(ACX_AGENT_RUNTIME_PRESET_ROOT_SERVICE, {
    presetRoot: PRESET_ROOT,
  } satisfies AgentRuntimePresetRootResources)
}
