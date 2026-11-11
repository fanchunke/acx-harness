import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load } from 'js-yaml'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const checkOnly = process.argv.length === 3 && process.argv[2] === '--check'
if (process.argv.length > 2 && !checkOnly) throw new Error('usage: generate-grpc.mjs [--check]')
const configuredSource = process.env.ACX_PROTOS_DIR
if (!configuredSource) throw new Error('ACX_PROTOS_DIR must point to the acx-protos repository root')
const source = realpathSync(resolve(configuredSource))
const inputPaths = ['*.proto', '**/buf.yaml', '**/buf.lock', 'buf.yaml', 'buf.lock']
const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim()
if (realpathSync(git('rev-parse', '--show-toplevel')) !== source || !existsSync(join(source, 'buf.yaml'))) {
  throw new Error('ACX_PROTOS_DIR must be a Git repository root containing buf.yaml')
}

function trackedInputs() {
  return git('ls-files', '-z', '--', ...inputPaths).split('\0').filter(Boolean).sort()
}

function sourceIdentity() {
  if (git('status', '--porcelain', '--untracked-files=all', '--', ...inputPaths)) {
    throw new Error('proto inputs or Buf configuration have uncommitted changes')
  }
  const files = trackedInputs()
  if (!files.some(path => path.endsWith('.proto')) || !files.includes('buf.lock')) {
    throw new Error('proto inputs and buf.lock must be tracked')
  }
  return { repository: 'acx-protos', commit: git('rev-parse', 'HEAD') }
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

function hashFile(path) {
  if (!lstatSync(path).isFile()) throw new Error(`generation inputs and outputs must be regular files: ${path}`)
  return hash(readFileSync(path))
}

function fileHashes(directory, prefix = '') {
  const entries = []
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const name = prefix + entry.name
    const path = join(directory, entry.name)
    if (entry.isDirectory()) entries.push(...Object.entries(fileHashes(path, `${name}/`)))
    else entries.push([name, hashFile(path)])
  }
  return Object.fromEntries(entries)
}

const require = createRequire(import.meta.url)
const pluginPackage = require.resolve('ts-proto/package.json')
const plugin = JSON.parse(readFileSync(pluginPackage, 'utf8'))
const templatePath = join(packageRoot, 'buf.gen.yaml')
const templateText = readFileSync(templatePath, 'utf8')
const template = load(templateText)
if (template?.plugins?.length !== 1 || template.plugins[0].local !== 'protoc-gen-ts_proto'
  || template.plugins[0].out !== 'src/generated') {
  throw new Error('expected one local ts-proto plugin writing src/generated')
}
// Use the package-local plugin, not an unrelated binary earlier in PATH.
template.plugins[0].local = [process.execPath, join(dirname(pluginPackage), plugin.bin['protoc-gen-ts_proto'])]
const identity = sourceIdentity()
const bufVersion = execFileSync('buf', ['--version'], { encoding: 'utf8' }).trim()
const output = join(packageRoot, 'src/generated')
const lock = join(packageRoot, '.grpc-generation-lock')
try {
  mkdirSync(lock)
} catch (error) {
  if (error.code === 'EEXIST') throw new Error('gRPC generation is already locked; inspect .grpc-generation-lock before removing a stale lock')
  throw error
}

let staging
let preserveBackup = false
try {
  staging = mkdtempSync(join(packageRoot, '.grpc-generation-'))
  // Generate from committed inputs so ignored files and concurrent edits cannot enter the schema.
  const stagedSource = join(staging, 'source')
  mkdirSync(stagedSource)
  const archive = execFileSync('git', ['-C', source, 'archive', identity.commit, '--', ...trackedInputs()], { maxBuffer: 32 * 1024 * 1024 })
  execFileSync('tar', ['-xf', '-', '-C', stagedSource], { input: archive, env: { ...process.env, LC_ALL: 'C' } })
  const inputSha256 = hash(JSON.stringify(fileHashes(stagedSource)))
  execFileSync('buf', ['generate', stagedSource, '--disable-symlinks', '--template', JSON.stringify(template), '--output', staging], {
    cwd: packageRoot,
    stdio: 'inherit',
  })
  if (JSON.stringify(sourceIdentity()) !== JSON.stringify(identity)) {
    throw new Error('proto inputs changed during generation; existing output was preserved')
  }
  const stagedOutput = join(staging, 'src/generated')
  const outputs = fileHashes(stagedOutput)
  if (Object.keys(outputs).length === 0 || Object.keys(outputs).some(path => !path.endsWith('.ts'))) {
    throw new Error('generation must produce nonempty TypeScript output')
  }
  const manifest = {
    version: 1,
    source: { ...identity, inputSha256 },
    tools: { buf: bufVersion, tsProto: plugin.version },
    templateSha256: hash(templateText),
    outputs,
  }
  writeFileSync(join(stagedOutput, 'generation.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  if (checkOnly) {
    const expected = fileHashes(stagedOutput)
    const actual = existsSync(output) ? fileHashes(output) : {}
    const different = [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
      .filter(path => expected[path] !== actual[path]).sort()
    if (different.length > 0) throw new Error(`gRPC generation differs: ${different.join(', ')}`)
    console.log('gRPC generated files and provenance match the configured source.')
  } else {
    const backup = join(staging, 'previous')
    if (existsSync(output)) renameSync(output, backup)
    try {
      renameSync(stagedOutput, output)
    } catch (error) {
      if (existsSync(backup)) {
        try { renameSync(backup, output) } catch (restoreError) {
          preserveBackup = true
          throw new AggregateError([error, restoreError], `generation replacement failed; previous output is preserved at ${backup}`)
        }
      }
      throw error
    }
    console.log(`Generated ${Object.keys(outputs).length} TypeScript files from acx-protos ${identity.commit}.`)
  }
} finally {
  try {
    if (staging !== undefined && !preserveBackup) rmSync(staging, { recursive: true, force: true })
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}
