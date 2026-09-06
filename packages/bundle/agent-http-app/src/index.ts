/// <reference types="node" />
/**
 * The ACX standalone HTTP application's command-line provider. A successful
 * parse publishes {@link ACX_AGENT_HTTP_APP_STARTUP_SERVICE}; the SQLite,
 * webserver, and transport rows wait for that service, so help and usage
 * failures start no listeners or persistence.
 * @module @acx/dsh-agent-http-app
 */

import { isAbsolute } from 'node:path'
import { Command } from 'commander'
import type { Context } from '@deepseek-ai/cordis'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'

/** Stable Cordis plugin name. */
export const name = 'acx-agent-http-app-startup'

/** Launcher service required before this app can parse its invocation. */
export const inject = ['cmdlineArgs']

/** Service that releases app-owned rows after startup validation succeeds. */
export const ACX_AGENT_HTTP_APP_STARTUP_SERVICE = 'acxAgentHttpAppStartup'

/** Hosts this app intentionally permits. */
export type AgentHttpAppHost = '127.0.0.1' | '0.0.0.0'

/** Startup values the standalone HTTP app publishes for dependent rows. */
export interface AgentHttpAppStartupValues {
  /** Bind host for the HTTP server. */
  host: AgentHttpAppHost
  /** Bind port for the HTTP server. */
  port: number
  /** Absolute SQLite database path. */
  database: string
  /** Absolute directory storing durable ACX session identity bindings. */
  bindingDirectory: string
}

interface ParsedOptions {
  database: string
  host: string
  port: string
}

const LOOPBACK_HOST: AgentHttpAppHost = '127.0.0.1'
const ALL_INTERFACES_HOST: AgentHttpAppHost = '0.0.0.0'
const DEFAULT_PORT = 8080
const MAX_PORT = 65535

function agentHttpCommand(): Command {
  return new Command()
    .name('dsh --profile acx-agent-http')
    .description('Serve ACX agents over authenticated HTTP and SSE.')
    .helpOption('-h, --help', 'show this help')
    .requiredOption('--database <absolute-path>', 'persist session state in this SQLite database')
    .option('--host <host>', 'bind host (127.0.0.1 or 0.0.0.0)', LOOPBACK_HOST)
    .option('--port <port>', 'bind port (0-65535)', String(DEFAULT_PORT))
    .addHelpText('after', `
Example:
  dsh --profile acx-agent-http --database /var/lib/acx/sessions.db
`)
}

function parseHost(program: Command, value: string): AgentHttpAppHost {
  if (value === LOOPBACK_HOST || value === ALL_INTERFACES_HOST) return value
  program.error('--host must be 127.0.0.1 or 0.0.0.0')
}

function parsePort(program: Command, value: string): number {
  if (!/^\d+$/u.test(value)) program.error('--port must be a number')
  const port = Number(value)
  if (!Number.isInteger(port) || port < 0 || port > MAX_PORT) {
    program.error('--port must be between 0 and 65535')
  }
  return port
}

function parseDatabase(program: Command, value: string): string {
  if (!isAbsolute(value)) program.error('--database must be absolute')
  return value
}

/**
 * Accept an ACX HTTP profile invocation and publish the bind and persistence
 * values its dependent rows read through `ctx.acxAgentHttpAppStartup`.
 * @param ctx - plugin context carrying command-line and exit launcher values.
 */
export function apply(ctx: Context): void {
  const program = agentHttpCommand()
  program.action((options: ParsedOptions) => {
    const database = parseDatabase(program, options.database)
    ctx.provide(ACX_AGENT_HTTP_APP_STARTUP_SERVICE, {
      host: parseHost(program, options.host),
      port: parsePort(program, options.port),
      database,
      bindingDirectory: `${database}.bindings`,
    } satisfies AgentHttpAppStartupValues)
  })
  parseCmdline(ctx, program)
}
