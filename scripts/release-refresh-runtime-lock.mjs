import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROJECT_ROOT } from './release-lib.mjs'
import {
  synchronizeDshOverrides,
  validateDshReleaseCohort,
} from './release-sync-dsh-overrides.mjs'

synchronizeDshOverrides()
const stagingDirectory = mkdtempSync(join(tmpdir(), 'acx-runtime-lock-'))
try {
  copyFileSync(join(PROJECT_ROOT, 'deploy/runtime-package.json'), join(stagingDirectory, 'package.json'))
  copyFileSync(
    join(PROJECT_ROOT, 'deploy/runtime-pnpm-workspace.yaml'),
    join(stagingDirectory, 'pnpm-workspace.yaml'),
  )
  const pnpmEntry = process.env.npm_execpath
  if (pnpmEntry === undefined) {
    execFileSync('pnpm', ['install', '--lockfile-only', '--ignore-scripts'], {
      cwd: stagingDirectory,
      stdio: 'inherit',
    })
  } else {
    execFileSync(process.execPath, [pnpmEntry, 'install', '--lockfile-only', '--ignore-scripts'], {
      cwd: stagingDirectory,
      stdio: 'inherit',
    })
  }
  copyFileSync(
    join(stagingDirectory, 'pnpm-lock.yaml'),
    join(PROJECT_ROOT, 'deploy/runtime-pnpm-lock.yaml'),
  )
} finally {
  rmSync(stagingDirectory, { recursive: true, force: true })
}
validateDshReleaseCohort()
