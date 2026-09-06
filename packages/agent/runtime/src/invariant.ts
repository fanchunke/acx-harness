/** Package-owned invariant companion for the ACX Agent runtime. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@acx/dsh-agent-runtime'

/** Stable Cordis companion name. */
export const name = 'acx-agent-runtime-invariant'

/** Invariant registry required by this companion. */
export const inject = ['invariants']

// No runtime invariant: per-turn relationships are owned by Agent lifecycle
// listeners and covered by behavior tests; no fixed companion assertion is valid.
const install: InvariantInstaller = () => {}

/** Register the package invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
