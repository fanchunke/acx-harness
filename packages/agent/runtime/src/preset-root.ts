/** Package-owned preset directory service. */

import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'

/** Stable Cordis plugin name. */
export const name = 'acx-agent-runtime-preset-root'

/** Service carrying the installed preset directory. */
export const ACX_AGENT_RUNTIME_PRESET_ROOT_SERVICE = 'acxAgentRuntimePresetRoot'

/** Resources consumed by the official DSH preset roster. */
export interface AgentRuntimePresetRootResources {
  readonly presetRoot: string
}

/** Absolute preset directory beside source or built modules. */
export const PRESET_ROOT = fileURLToPath(new URL('../presets/', import.meta.url))

/** Publish the package-owned preset directory. */
export function apply(ctx: Context): void {
  ctx.provide(ACX_AGENT_RUNTIME_PRESET_ROOT_SERVICE, { presetRoot: PRESET_ROOT })
}
