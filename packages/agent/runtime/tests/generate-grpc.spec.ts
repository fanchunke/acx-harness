import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const runtimeRoot = fileURLToPath(new URL('../', import.meta.url))
const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('gRPC generation CLI', () => {
  it('replaces stale output with a reproducible manifest and checks without rewriting files', () => {
    const fixture = createFixture()
    const generated = fixture.run()
    expect(generated.error).toBeUndefined()
    expect(generated.status, generated.stderr).toBe(0)
    expect(readdirSync(fixture.output).sort()).toEqual(['client.ts', 'generation.json'])
    const client = join(fixture.output, 'client.ts')
    const provenance = join(fixture.output, 'generation.json')
    const manifest = JSON.parse(readFileSync(provenance, 'utf8')) as {
      version: number
      source: { repository: string; commit: string; inputSha256: string }
      tools: { buf: string; tsProto: string }
      templateSha256: string
      outputs: Record<string, string>
    }
    expect(manifest.version).toBe(1)
    expect(manifest.source).toMatchObject({ repository: 'acx-protos', commit: fixture.commit })
    expect(manifest.source.inputSha256).toMatch(/^[0-9a-f]{64}$/u)
    expect(manifest.tools).toEqual({ buf: '1.61.0', tsProto: expect.any(String) })
    expect(manifest.templateSha256).toBe(sha256(readFileSync(join(fixture.packageRoot, 'buf.gen.yaml'))))
    expect(manifest.outputs).toEqual({ 'client.ts': sha256(readFileSync(client)) })

    const unchangedTime = new Date('2000-01-01T00:00:00.000Z')
    for (const path of [client, provenance]) utimesSync(path, unchangedTime, unchangedTime)
    const before = [readFileSync(client, 'utf8'), readFileSync(provenance, 'utf8')]
    const checked = fixture.run(['--check'])
    expect(checked.status, checked.stderr).toBe(0)
    expect([readFileSync(client, 'utf8'), readFileSync(provenance, 'utf8')]).toEqual(before)
    expect([statSync(client).mtimeMs, statSync(provenance).mtimeMs]).toEqual([
      unchangedTime.getTime(), unchangedTime.getTime(),
    ])
    expectNoStaging(fixture.packageRoot)
  })

  it('preserves existing output and removes partial staging when generation fails', () => {
    const fixture = createFixture()
    const failed = fixture.run([], 'fail')
    expect(failed.error).toBeUndefined()
    expect(failed.status).not.toBe(0)
    expect(failed.stderr).toContain('fake Buf generation failed')
    expect(readdirSync(fixture.output)).toEqual(['legacy.ts'])
    expect(readFileSync(join(fixture.output, 'legacy.ts'), 'utf8')).toBe('export const previous = true\n')
    expectNoStaging(fixture.packageRoot)
  })

  it('reports modified and extra files without overwriting them in check mode', () => {
    const fixture = createFixture()
    const generated = fixture.run()
    expect(generated.status, generated.stderr).toBe(0)
    writeFileSync(join(fixture.output, 'client.ts'), 'export const locallyEdited = true\n')
    writeFileSync(join(fixture.output, 'extra.ts'), 'export const extra = true\n')
    const manifestBefore = readFileSync(join(fixture.output, 'generation.json'), 'utf8')

    const checked = fixture.run(['--check'])
    expect(checked.status).not.toBe(0)
    expect(checked.stderr).toContain('gRPC generation differs: client.ts, extra.ts')
    expect(readFileSync(join(fixture.output, 'client.ts'), 'utf8')).toBe('export const locallyEdited = true\n')
    expect(readFileSync(join(fixture.output, 'extra.ts'), 'utf8')).toBe('export const extra = true\n')
    expect(readFileSync(join(fixture.output, 'generation.json'), 'utf8')).toBe(manifestBefore)
    expectNoStaging(fixture.packageRoot)
  })

  it.each(['api/service.proto', 'buf.yaml', 'buf.lock'])('rejects uncommitted schema input %s before generation', (path) => {
    const fixture = createFixture()
    writeFileSync(join(fixture.source, path), 'uncommitted input\n')
    const failed = fixture.run()
    expect(failed.status).not.toBe(0)
    expect(failed.stderr).toContain('proto inputs or Buf configuration have uncommitted changes')
    expect(readdirSync(fixture.output)).toEqual(['legacy.ts'])
    expectNoStaging(fixture.packageRoot)
  })

  it('allows dirty documentation while generating only committed schema inputs', () => {
    const fixture = createFixture()
    writeFileSync(join(fixture.source, 'README.md'), 'Local documentation edits\n')
    writeFileSync(join(fixture.source, 'ignored.proto'), 'must not enter the archived schema\n')
    const generated = fixture.run()
    expect(generated.status, generated.stderr).toBe(0)
    const trace = JSON.parse(readFileSync(fixture.trace, 'utf8')) as {
      ignoredInputPresent: boolean
      documentationPresent: boolean
      schema: string
    }
    expect(trace).toEqual({
      ignoredInputPresent: false,
      documentationPresent: false,
      schema: 'syntax = "proto3";\nmessage Example {}\n',
    })
    expect(readFileSync(join(fixture.source, 'README.md'), 'utf8')).toBe('Local documentation edits\n')
    expect(readFileSync(join(fixture.source, 'ignored.proto'), 'utf8')).toBe('must not enter the archived schema\n')
    expectNoStaging(fixture.packageRoot)
  })

  it('leaves an existing generation lock and output intact', () => {
    const fixture = createFixture()
    const lock = join(fixture.packageRoot, '.grpc-generation-lock')
    mkdirSync(lock)
    writeFileSync(join(lock, 'owner'), 'another invocation\n')
    const failed = fixture.run()
    expect(failed.status).not.toBe(0)
    expect(failed.stderr).toContain('gRPC generation is already locked')
    expect(readFileSync(join(lock, 'owner'), 'utf8')).toBe('another invocation\n')
    expect(readdirSync(fixture.output)).toEqual(['legacy.ts'])
    expect(readdirSync(fixture.packageRoot).filter(name => name.startsWith('.grpc-generation-'))).toEqual([
      '.grpc-generation-lock',
    ])
  })
})

function createFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'acx-grpc-generator-'))
  temporaryDirectories.push(directory)
  const packageRoot = join(directory, 'runtime')
  const source = join(directory, 'schema')
  const bin = join(directory, 'bin')
  const trace = join(directory, 'buf-trace.json')
  const output = join(packageRoot, 'src/generated')
  for (const path of [join(packageRoot, 'scripts'), join(source, 'api'), bin, output]) mkdirSync(path, { recursive: true })
  copyFileSync(join(runtimeRoot, 'scripts/generate-grpc.mjs'), join(packageRoot, 'scripts/generate-grpc.mjs'))
  copyFileSync(join(runtimeRoot, 'buf.gen.yaml'), join(packageRoot, 'buf.gen.yaml'))
  symlinkSync(join(runtimeRoot, 'node_modules'), join(packageRoot, 'node_modules'), 'dir')
  writeFileSync(join(output, 'legacy.ts'), 'export const previous = true\n')
  writeFileSync(join(source, 'api/service.proto'), 'syntax = "proto3";\nmessage Example {}\n')
  writeFileSync(join(source, 'buf.yaml'), 'version: v2\nmodules:\n  - path: .\n')
  writeFileSync(join(source, 'buf.lock'), 'version: v2\ndeps: []\n')
  writeFileSync(join(source, 'README.md'), 'Committed documentation\n')
  writeFileSync(join(source, '.gitignore'), 'ignored.proto\n')
  const git = (...args: string[]) => execFileSync('git', [
    '-C', source, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Generator Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '--quiet')
  git('add', '.')
  git('commit', '--quiet', '-m', 'Keep generator fixture schema reproducible')
  const commit = git('rev-parse', 'HEAD')
  writeFileSync(join(bin, 'buf'), FAKE_BUF, { mode: 0o755 })

  return {
    packageRoot, source, output, trace, commit,
    run(args: string[] = [], mode = 'success') {
      return spawnSync(process.execPath, [join(packageRoot, 'scripts/generate-grpc.mjs'), ...args], {
        cwd: packageRoot,
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
          ACX_PROTOS_DIR: source,
          FAKE_BUF_MODE: mode,
          FAKE_BUF_TRACE: trace,
        },
      })
    },
  }
}

function expectNoStaging(packageRoot: string): void {
  expect(readdirSync(packageRoot).filter(name => name.startsWith('.grpc-generation-'))).toEqual([])
}

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

const FAKE_BUF = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log('1.61.0')
  process.exit(0)
}
if (args[0] !== 'generate') throw new Error('unexpected fake Buf command')
const source = args[1]
const template = JSON.parse(args[args.indexOf('--template') + 1])
const output = path.join(args[args.indexOf('--output') + 1], template.plugins[0].out)
const schema = fs.readFileSync(path.join(source, 'api/service.proto'), 'utf8')
fs.mkdirSync(output, { recursive: true })
fs.writeFileSync(path.join(output, 'client.ts'), 'export const schema = ' + JSON.stringify(schema) + '\\n')
fs.writeFileSync(process.env.FAKE_BUF_TRACE, JSON.stringify({
  ignoredInputPresent: fs.existsSync(path.join(source, 'ignored.proto')),
  documentationPresent: fs.existsSync(path.join(source, 'README.md')),
  schema,
}))
if (process.env.FAKE_BUF_MODE === 'fail') {
  console.error('fake Buf generation failed')
  process.exit(7)
}
`
