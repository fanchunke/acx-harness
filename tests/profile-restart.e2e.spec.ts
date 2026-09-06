import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dump, load } from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_PACKAGE = resolve(PROJECT_ROOT, 'node_modules/@deepseek-ai/dsh/package.json')
const DSH_BIN = join(dirname(DSH_PACKAGE), 'lib/bin.js')
const TOKEN = 'acx-e2e-token-that-is-at-least-32-bytes'
const SESSION_ID = '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1'
const TURN_BINDING = {
  tenantId: 'tenant-e2e',
  appId: '42',
  userId: 'user-e2e',
  channel: 'api',
} as const

interface RunningDsh {
  readonly logs: () => string
  stop(): Promise<void>
}

interface CommandOutput {
  readonly stdout: string
  readonly stderr: string
}

const temporaryDirectories: string[] = []
const runningProcesses: RunningDsh[] = []

afterEach(async () => {
  await Promise.allSettled(runningProcesses.splice(0).map(process => process.stop()))
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('installed ACX profiles', () => {
  it('resumes one SQLite session after a real dsh process restart', async () => {
    const fixture = prepareInstalledProfile()
    const manifest = JSON.parse(readFileSync(fixture.profileManifest, 'utf8')) as {
      dependencies?: Record<string, string>
      dsh?: { profile?: { patchReload?: string } }
    }
    expect(manifest.dependencies).toHaveProperty('@acx/dsh-agent-runtime')
    expect(manifest.dependencies).toHaveProperty('@acx/dsh-agent-http-ingress')
    expect(manifest.dependencies).toHaveProperty('@acx/dsh-agent-http-app')
    expect(manifest.dsh?.profile?.patchReload).toBe('startup')

    const firstPort = await availablePort()
    const first = startDsh(fixture.home, fixture.database, firstPort, fixture.cwd)
    runningProcesses.push(first)
    await waitForHealth(firstPort, first)

    const firstEvents = await submitTurn(firstPort, 'restart-e2e-1')
    expect(firstEvents).toContain('event: turn.accepted')
    expect(turnId(firstEvents)).toBe(1)
    expect(firstEvents).toContain('event: turn.failed')

    await first.stop()
    runningProcesses.splice(runningProcesses.indexOf(first), 1)
    expect(statSync(fixture.database).size).toBeGreaterThan(0)

    const secondPort = await availablePort()
    const second = startDsh(fixture.home, fixture.database, secondPort, fixture.cwd)
    runningProcesses.push(second)
    await waitForHealth(secondPort, second)

    const mismatched = await requestTurn(secondPort, 'restart-e2e-mismatch', {
      ...TURN_BINDING,
      appId: '43',
    })
    expect(mismatched.response.status, mismatched.body).toBe(409)
    expect(JSON.parse(mismatched.body)).toEqual({
      code: 'SESSION_BINDING_MISMATCH',
      message: 'session is bound to a different ACX identity',
      requestId: 'restart-e2e-mismatch',
    })

    const secondEvents = await submitTurn(secondPort, 'restart-e2e-2')
    expect(secondEvents).toContain('event: turn.accepted')
    expect(turnId(secondEvents)).toBe(2)
    expect(secondEvents).toContain('event: turn.failed')
  }, 120_000)

  it('installs the Web bundle over the official web profile', () => {
    const fixture = prepareInstalledWebProfile()
    const manifest = JSON.parse(readFileSync(fixture.profileManifest, 'utf8')) as {
      dependencies?: Record<string, string>
      dsh?: { profile?: { bundles?: string[] } }
    }
    expect(manifest.dependencies).toHaveProperty('@acx/dsh-agent-runtime')
    expect(manifest.dependencies).toHaveProperty('@acx/dsh-agent-web-app')
    expect(manifest.dsh?.profile?.bundles).toContain('@deepseek-ai/dsh-web-app')
    expect(manifest.dsh?.profile?.bundles?.at(-1)).toBe('@acx/dsh-agent-web-app')

    const dump = runDsh(['--profile', 'web', '--dump-config'], {
      DSH_HOME: fixture.home,
    }, fixture.cwd)
    expect(dump.stdout).toContain("name: '@acx/dsh-agent-runtime'")
    expect(dump.stdout).toContain('@acx/dsh-agent-runtime/preset-root')
    expect(dump.stdout).toContain('default: acx-customer-support')
    expect(dump.stdout).toContain('acx-agent-web-session-persistence-sqlite')
  }, 120_000)
})

function prepareInstalledProfile(): {
  home: string
  database: string
  cwd: string
  profileManifest: string
} {
  const root = mkdtempSync(join(tmpdir(), 'acx-profile-restart-'))
  temporaryDirectories.push(root)
  const packageDirectory = preparePackageDirectory(root, [
    '@acx/dsh-agent-runtime',
    '@acx/dsh-agent-http-ingress',
    '@acx/dsh-agent-http-app',
  ])
  const home = join(root, 'dsh-home')
  const cwd = join(root, 'runtime')
  mkdirSync(cwd)
  writeAcxRegistryGuard(cwd)

  const archives = readdirSync(packageDirectory)
  const runtimeArchive = join(
    packageDirectory,
    requiredMatch(archives, /^acx-dsh-agent-runtime-.*\.tgz$/u),
  )
  const ingressArchive = join(
    packageDirectory,
    requiredMatch(archives, /^acx-dsh-agent-http-ingress-.*\.tgz$/u),
  )
  const appArchive = join(
    packageDirectory,
    requiredMatch(archives, /^acx-dsh-agent-http-app-.*\.tgz$/u),
  )

  const profileDirectory = join(home, 'profiles', 'acx-agent-http')
  mkdirSync(profileDirectory, { recursive: true })
  writeProfileWorkspace(profileDirectory, {
    '@acx/dsh-agent-http-ingress': `file:${ingressArchive}`,
    '@acx/dsh-agent-runtime': `file:${runtimeArchive}`,
  })

  runDsh([
    'plugin', '--profile', 'acx-agent-http', 'add',
    runtimeArchive,
    ingressArchive,
  ], {
    DSH_HOME: home,
  }, cwd)

  runDsh(['plugin', '--profile', 'acx-agent-http', 'add', appArchive], {
    DSH_HOME: home,
  }, cwd)

  const profileManifest = join(profileDirectory, 'package.json')
  runPnpm(['pkg', 'set', 'dsh.profile.patchReload=startup'], profileDirectory)
  assertInstalledAcxReferencesAreExact(profileDirectory)
  assertProfileDshRelease(profileDirectory)

  return {
    home,
    database: join(root, 'sessions.db'),
    cwd,
    profileManifest,
  }
}

function prepareInstalledWebProfile(): {
  home: string
  cwd: string
  profileManifest: string
} {
  const root = mkdtempSync(join(tmpdir(), 'acx-web-profile-install-'))
  temporaryDirectories.push(root)
  const packageDirectory = preparePackageDirectory(root, [
    '@acx/dsh-agent-runtime',
    '@acx/dsh-agent-web-app',
  ])
  const home = join(root, 'dsh-home')
  const cwd = join(root, 'runtime')
  mkdirSync(cwd)
  writeAcxRegistryGuard(cwd)

  const archives = readdirSync(packageDirectory)
  const runtimeArchive = join(
    packageDirectory,
    requiredMatch(archives, /^acx-dsh-agent-runtime-.*\.tgz$/u),
  )
  const appArchive = join(
    packageDirectory,
    requiredMatch(archives, /^acx-dsh-agent-web-app-.*\.tgz$/u),
  )

  const profileDirectory = join(home, 'profiles', 'web')
  mkdirSync(profileDirectory, { recursive: true })
  writeProfileWorkspace(profileDirectory, {
    '@acx/dsh-agent-runtime': `file:${runtimeArchive}`,
  })

  runDsh([
    'plugin', '--profile', 'web', 'add',
    runtimeArchive,
  ], {
    DSH_HOME: home,
  }, cwd)

  runDsh(['plugin', '--profile', 'web', 'add', appArchive], {
    DSH_HOME: home,
  }, cwd)

  assertInstalledAcxReferencesAreExact(profileDirectory)
  assertProfileDshRelease(profileDirectory)
  return {
    home,
    cwd,
    profileManifest: join(profileDirectory, 'package.json'),
  }
}

function preparePackageDirectory(root: string, packages: readonly string[]): string {
  const supplied = process.env.ACX_RELEASE_ARTIFACTS_DIR
  if (supplied !== undefined) {
    if (!isAbsolute(supplied)) {
      throw new Error('ACX_RELEASE_ARTIFACTS_DIR must be absolute')
    }
    return supplied
  }

  const directory = join(root, 'packages')
  mkdirSync(directory)
  for (const packageName of packages) {
    runPnpm([
      '--filter', packageName,
      'pack', '--pack-destination', directory,
    ], PROJECT_ROOT)
  }
  return directory
}

function startDsh(home: string, database: string, port: number, cwd: string): RunningDsh {
  const child = spawn(process.execPath, [
    DSH_BIN,
    '--profile', 'acx-agent-http',
    '--host', '127.0.0.1',
    '--port', String(port),
    '--database', database,
  ], {
    cwd,
    env: runtimeEnvironment({
      DSH_HOME: home,
      ACX_BACKEND_BASE_URL: 'http://127.0.0.1:9',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout?.on('data', chunk => { output += String(chunk) })
  child.stderr?.on('data', chunk => { output += String(chunk) })
  let stopped = false

  return {
    logs: () => output,
    async stop() {
      if (stopped) return
      stopped = true
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGTERM')
      await waitForExit(child, 10_000)
    },
  }
}

async function submitTurn(port: number, requestId: string): Promise<string> {
  const { body, response } = await requestTurn(port, requestId, TURN_BINDING)
  expect(response.status, body).toBe(200)
  return body
}

async function requestTurn(
  port: number,
  requestId: string,
  binding: {
    readonly tenantId: string
    readonly appId: string
    readonly userId: string
    readonly channel: string
  },
): Promise<{ readonly response: Response; readonly body: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/v1/agent/turns`, {
    method: 'POST',
    headers: {
      accept: 'text/event-stream',
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      'x-acx-delegated-authorization': 'Bearer delegated-e2e-jwt',
    },
    body: JSON.stringify({
      requestId,
      sessionId: SESSION_ID,
      ...binding,
      metadata: {},
      message: 'hello',
    }),
  })
  const body = await response.text()
  return { response, body }
}

function turnId(events: string): number {
  const acceptedBlock = events.split('\n\n').find(block => block.startsWith('event: turn.accepted\n'))
  if (acceptedBlock === undefined) throw new Error(`turn.accepted missing from ${events}`)
  const dataLine = acceptedBlock.split('\n').find(line => line.startsWith('data: '))
  if (dataLine === undefined) throw new Error('turn.accepted data is missing')
  const parsed = JSON.parse(dataLine.slice('data: '.length)) as { turnId?: unknown }
  if (typeof parsed.turnId !== 'number') throw new Error('turn.accepted turnId is missing')
  return parsed.turnId
}

async function waitForHealth(port: number, process: RunningDsh): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`)
      if (response.status === 200) return
    } catch {
      // The listener is not ready yet.
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`dsh did not become healthy:\n${process.logs()}`)
}

async function availablePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolvePromise)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('failed to allocate an IPv4 test port')
  }
  const port = address.port
  await new Promise<void>((resolvePromise, reject) => {
    server.close(error => error === undefined ? resolvePromise() : reject(error))
  })
  return port
}

function runDsh(
  args: readonly string[],
  environment: Record<string, string>,
  cwd: string,
): CommandOutput {
  return runNode([DSH_BIN, ...args], cwd, {
    NPM_CONFIG_USERCONFIG: join(cwd, '.npmrc'),
    ...environment,
  })
}

function runPnpm(args: readonly string[], cwd: string): void {
  const pnpmEntry = process.env.npm_execpath
  if (pnpmEntry !== undefined) {
    runNode([pnpmEntry, ...args], cwd)
    return
  }
  runProcess('pnpm', args, cwd)
}

function runNode(
  args: readonly string[],
  cwd: string,
  environment: Record<string, string> = {},
): CommandOutput {
  return runProcess(process.execPath, args, cwd, environment)
}

function runProcess(
  executable: string,
  args: readonly string[],
  cwd: string,
  environment: Record<string, string> = {},
): CommandOutput {
  const result = spawnSync(executable, args, {
    cwd,
    env: runtimeEnvironment(environment),
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    throw new Error([
      `command failed (${String(result.status)}): ${executable} ${args.join(' ')}`,
      result.stdout,
      result.stderr,
    ].filter(Boolean).join('\n'))
  }
  return { stdout: result.stdout, stderr: result.stderr }
}

function runtimeEnvironment(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const environment = { ...process.env, ...overrides }
  delete environment.DEEPSEEK_API_KEY
  delete environment.DEEPSEEK_BASE_URL
  environment.ACX_AGENT_HTTP_TOKEN = TOKEN
  return environment
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  let timeout: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      new Promise<void>((resolvePromise) => child.once('exit', () => resolvePromise())),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('dsh did not stop after SIGTERM')), timeoutMs)
      }),
    ])
  } catch (error) {
    child.kill('SIGKILL')
    await new Promise<void>((resolvePromise) => child.once('exit', () => resolvePromise()))
    throw error
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
  }
}

function requiredMatch(values: readonly string[], pattern: RegExp): string {
  const value = values.find(candidate => pattern.test(candidate))
  if (value === undefined) throw new Error(`archive matching ${String(pattern)} was not packed`)
  return value
}

function writeAcxRegistryGuard(directory: string): void {
  writeFileSync(join(directory, '.npmrc'), [
    '@acx:registry=http://127.0.0.1:9/',
    'fetch-retries=0',
    '',
  ].join('\n'))
}

function writeProfileWorkspace(
  profileDirectory: string,
  acxOverrides: Readonly<Record<string, string>>,
): void {
  const template = load(readFileSync(
    resolve(PROJECT_ROOT, 'deploy/profile-pnpm-workspace.yaml'),
    'utf8',
  )) as {
    packages: string[]
    nodeLinker: string
    autoInstallPeers: boolean
    overrides: Record<string, string>
    allowBuilds: Record<string, boolean>
  }
  const dshOverrides = Object.fromEntries(Object.entries(template.overrides)
    .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')))
  writeFileSync(join(profileDirectory, 'pnpm-workspace.yaml'), dump({
    ...template,
    overrides: { ...acxOverrides, ...dshOverrides },
  }, {
    lineWidth: -1,
    noRefs: true,
    quotingType: "'",
  }))
}

function assertInstalledAcxReferencesAreExact(profileDirectory: string): void {
  const scopeDirectory = join(profileDirectory, 'node_modules', '@acx')
  for (const packageDirectory of readdirSync(scopeDirectory)) {
    const manifest = JSON.parse(readFileSync(
      join(scopeDirectory, packageDirectory, 'package.json'),
      'utf8',
    )) as {
      name?: string
      version?: string
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
    }
    for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
      for (const [dependency, specifier] of Object.entries(manifest[section] ?? {})) {
        if (!dependency.startsWith('@acx/')) continue
        expect(specifier, `${String(manifest.name)} ${section}.${dependency}`).toBe(manifest.version)
      }
    }
  }
}

function assertProfileDshRelease(profileDirectory: string): void {
  const runtimeManifest = JSON.parse(readFileSync(
    resolve(PROJECT_ROOT, 'deploy/runtime-package.json'),
    'utf8',
  )) as { dependencies?: Record<string, string> }
  const expectedVersion = runtimeManifest.dependencies?.['@deepseek-ai/dsh']
  if (expectedVersion === undefined) throw new Error('container runtime DSH version is missing')
  const lock = load(readFileSync(join(profileDirectory, 'pnpm-lock.yaml'), 'utf8')) as {
    packages?: Record<string, unknown>
    snapshots?: Record<string, unknown>
  }
  const keys = [...Object.keys(lock.packages ?? {}), ...Object.keys(lock.snapshots ?? {})]
  const versions = keys.flatMap((key) => {
    const separator = key.indexOf('@', 1)
    if (separator <= 0) return []
    const name = key.slice(0, separator)
    if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) return []
    return [{ name, version: key.slice(separator + 1).split('(', 1)[0] ?? '' }]
  })
  expect(versions.length).toBeGreaterThan(0)
  for (const entry of versions) {
    expect(entry.version, `profile lock ${entry.name}`).toBe(expectedVersion)
  }
}
