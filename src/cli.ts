#!/usr/bin/env node
/** Command-line entry: configuration, wiring, and lifecycle. */

import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import {
  DEFAULT_BASE_URL,
  DEFAULT_PORT,
  defaultConfig,
  describeConfig,
  expandHome,
  parseHeaderPairs,
  type GatewayConfig,
  type ToolMode,
} from './config.js'
import { createGatewayServer, GATEWAY_VERSION, type GatewayDeps } from './server.js'
import { FreeModelCatalog, DEFAULT_MODEL_REFRESH_INTERVAL_MS } from './upstream/catalog.js'
import { PluginLogger, DEFAULT_LOG_MAX_AGE_DAYS } from './upstream/logger.js'
import { bunTransportAvailable, bunTransportError, createBunFetch } from './upstream/bun-transport.js'
import { clearDispatchers, dispatcherFor, ProxyPool } from './upstream/proxy-pool.js'
import { projectIdentityFor } from './upstream/project-identity.js'
import { SessionRegistry } from './gateway/session.js'
import { environmentBlock, gitRootOf } from './upstream/opencode-protocol.js'

const HELP = `opencode-local-gateway ${GATEWAY_VERSION}

OpenAI-compatible local gateway for OpenCode free-tier models.

Usage:
  ocg [options]

Core:
  --host <addr>              Listen address (default 127.0.0.1)
  --port <n>                 Listen port (default ${DEFAULT_PORT}, 0 = ephemeral)
  --api-key <key>            Require this bearer token from clients
  --allow-public             Allow a non-loopback bind without --api-key
  --cors                     Send permissive CORS headers (browser clients)
  --base-url <url>           Upstream base (default ${DEFAULT_BASE_URL})
  --upstream-key <key>       Upstream credential (default "public")
  --timeout-ms <n>           Per-request deadline (default 600000)
  --min-output-tokens <n>    Raise small caller budgets to this value (default 32000)

Wire shaping:
  --user-agent <ua>          Protocol User-Agent (default opencode/latest/2.2.0/cli)
  --client <name>            x-opencode-client value (default cli)
  --project <id>             Explicit x-opencode-project
  --project-dir <dir>        Directory used to derive the project id (default cwd)
  --header <k=v>             Extra upstream header; repeatable or comma separated
  --[no-]tracing             Send the b3/traceparent pair (default on)
  --[no-]tool-strict         Send strict:false on tool declarations (default on)
  --tool-mode <mode>         full | lean | auto (default auto; lean shaves large tool blocks)
  --[no-]bun-transport       Use the wreq-js TLS transport when installed (default on)

Models:
  --refresh-ms <n>           Catalog refresh interval, 0 disables (default 300000)
  --extra-models <ids>       Comma-separated ids to offer even when unknown
  --include-deprecated       Offer models the registry marks deprecated
  --catalog-url <url>        Override the registry URL (diagnostics)

Egress:
  --proxy <url>              HTTP(S)/SOCKS proxy; repeatable/comma separated, "direct" allowed
  --proxy-cooldown-ms <n>    Cooldown after a connection failure (default 60000)

Runtime:
  --data-dir <dir>           State directory (default ./.ocg)
  --log-dir <dir>            Log directory (default <data-dir>/logs)
  --log-level <level>        debug | info | warn | error | off (default info)
  --dump-requests <file>     Diagnostic: write every exact upstream request body to this JSONL file
  --help, --version

Environment: every flag maps to OCG_<UPPER_SNAKE>, e.g. OCG_PORT, OCG_API_KEY,
OCG_PROXIES="http://127.0.0.1:7890,socks5h://127.0.0.1:1080".
`

interface Parsed {
  config: GatewayConfig
  help: boolean
  version: boolean
  allowPublic: boolean
}

function env(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined || value === '' ? undefined : value
}

function int(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative number`)
  return Math.floor(parsed)
}

function list(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined
  const items = value.split(',').map(item => item.trim()).filter(Boolean)
  return items
}

function toolMode(value: string | undefined): ToolMode | undefined {
  if (value === undefined) return undefined
  if (value === 'full' || value === 'lean' || value === 'auto') return value
  throw new Error('--tool-mode must be full, lean or auto')
}

function logLevel(value: string | undefined): GatewayConfig['logLevel'] | undefined {
  if (value === undefined) return undefined
  if (value === 'debug' || value === 'info' || value === 'warn' || value === 'error' || value === 'off') return value
  throw new Error('--log-level must be debug, info, warn, error or off')
}

export function loadConfig(argv: string[]): Parsed {
  const parsed = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      'api-key': { type: 'string' },
      'allow-public': { type: 'boolean' },
      cors: { type: 'boolean' },
      'base-url': { type: 'string' },
      'upstream-key': { type: 'string' },
      'timeout-ms': { type: 'string' },
      'min-output-tokens': { type: 'string' },
      'user-agent': { type: 'string' },
      client: { type: 'string' },
      project: { type: 'string' },
      'project-dir': { type: 'string' },
      header: { type: 'string', multiple: true },
      tracing: { type: 'boolean' },
      'no-tracing': { type: 'boolean' },
      'tool-strict': { type: 'boolean' },
      'no-tool-strict': { type: 'boolean' },
      'tool-mode': { type: 'string' },
      'bun-transport': { type: 'boolean' },
      'no-bun-transport': { type: 'boolean' },
      'refresh-ms': { type: 'string' },
      'extra-models': { type: 'string' },
      'include-deprecated': { type: 'boolean' },
      'catalog-url': { type: 'string' },
      proxy: { type: 'string', multiple: true },
      'proxy-cooldown-ms': { type: 'string' },
      'data-dir': { type: 'string' },
      'log-dir': { type: 'string' },
      'log-level': { type: 'string' },
      'dump-requests': { type: 'string' },
      'max-image-bytes': { type: 'string' },
      'max-request-bytes': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  })

  const config = defaultConfig()
  const values = parsed.values

  if (values.help || values.version) {
    return { config, help: Boolean(values.help), version: Boolean(values.version), allowPublic: false }
  }

  config.host = values.host ?? env('OCG_HOST') ?? config.host
  config.port = int(values.port ?? env('OCG_PORT'), 'port', config.port)
  config.apiKey = values['api-key'] ?? env('OCG_API_KEY') ?? config.apiKey
  config.cors = Boolean(values.cors) || env('OCG_CORS') === '1'
  config.baseUrl = values['base-url'] ?? env('OCG_BASE_URL') ?? config.baseUrl
  config.upstreamApiKey = values['upstream-key'] ?? env('OCG_UPSTREAM_KEY') ?? config.upstreamApiKey
  config.userAgent = values['user-agent'] ?? env('OCG_USER_AGENT') ?? config.userAgent
  config.client = values.client ?? env('OCG_CLIENT') ?? config.client
  config.project = values.project ?? env('OCG_PROJECT') ?? config.project
  config.projectDir = expandHome(values['project-dir'] ?? env('OCG_PROJECT_DIR') ?? config.projectDir)
  config.timeoutMs = int(values['timeout-ms'] ?? env('OCG_TIMEOUT_MS'), 'timeout-ms', config.timeoutMs)
  config.minOutputTokens = int(values['min-output-tokens'] ?? env('OCG_MIN_OUTPUT_TOKENS'), 'min-output-tokens', config.minOutputTokens)
  config.refreshIntervalMs = int(values['refresh-ms'] ?? env('OCG_REFRESH_MS'), 'refresh-ms', config.refreshIntervalMs)
  config.proxyCooldownMs = int(values['proxy-cooldown-ms'] ?? env('OCG_PROXY_COOLDOWN_MS'), 'proxy-cooldown-ms', config.proxyCooldownMs)
  config.maxImageBytes = int(values['max-image-bytes'] ?? env('OCG_MAX_IMAGE_BYTES'), 'max-image-bytes', config.maxImageBytes)
  config.maxRequestBytes = int(values['max-request-bytes'] ?? env('OCG_MAX_REQUEST_BYTES'), 'max-request-bytes', config.maxRequestBytes)
  config.dataDir = expandHome(values['data-dir'] ?? env('OCG_DATA_DIR') ?? config.dataDir)
  config.logDir = expandHome(values['log-dir'] ?? env('OCG_LOG_DIR') ?? path.join(config.dataDir, 'logs'))
  config.logLevel = logLevel(values['log-level'] ?? env('OCG_LOG_LEVEL')) ?? config.logLevel
  config.dumpRequestsTo = expandHome(values['dump-requests'] ?? env('OCG_DUMP_REQUESTS') ?? '')
  config.toolMode = toolMode(values['tool-mode'] ?? env('OCG_TOOL_MODE')) ?? config.toolMode
  config.includeDeprecated = Boolean(values['include-deprecated']) || env('OCG_INCLUDE_DEPRECATED') === '1'
  config.catalogUrl = values['catalog-url'] ?? env('OCG_CATALOG_URL') ?? config.catalogUrl

  const extraModels = list(values['extra-models'] ?? env('OCG_EXTRA_MODELS'))
  if (extraModels) config.extraModels = extraModels

  const proxies = [
    ...(list(env('OCG_PROXIES')) ?? []),
    ...(values.proxy ?? []).flatMap(item => item.split(',')),
  ].map(item => item.trim()).filter(Boolean)
  if (proxies.length) config.proxies = proxies

  const headerPairs = [
    ...(env('OCG_EXTRA_HEADERS') ? [env('OCG_EXTRA_HEADERS')] : []),
    ...(values.header ?? []),
  ].filter((value): value is string => typeof value === 'string')
  if (headerPairs.length) config.extraHeaders = parseHeaderPairs(headerPairs.join(','))

  if (values.tracing) config.tracing = true
  if (values['no-tracing']) config.tracing = false
  if (values['tool-strict']) config.toolStrict = true
  if (values['no-tool-strict']) config.toolStrict = false
  if (values['bun-transport']) config.bunTransport = true
  if (values['no-bun-transport']) config.bunTransport = false

  if (config.port > 65_535) throw new Error('port must be between 0 and 65535')
  if (!/^https?:\/\//i.test(config.baseUrl)) throw new Error('--base-url must be an http(s) URL')

  return {
    config,
    help: false,
    version: false,
    allowPublic: Boolean(values['allow-public']) || env('OCG_ALLOW_PUBLIC') === '1',
  }
}

function isLoopback(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost'
}

function environmentFor(projectDir: string): () => string {
  return () => {
    const root = gitRootOf(projectDir)
    return environmentBlock(projectDir, root !== undefined, process.platform, root ?? projectDir)
  }
}

async function main(): Promise<void> {
  let loaded: Parsed
  try {
    loaded = loadConfig(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`)
    process.exitCode = 1
    return
  }
  if (loaded.help) { process.stdout.write(HELP); return }
  if (loaded.version) { process.stdout.write(`${GATEWAY_VERSION}\n`); return }

  const { config, allowPublic } = loaded
  if (!isLoopback(config.host) && !config.apiKey && !allowPublic) {
    process.stderr.write('Refusing to listen on a non-loopback address without --api-key. Pass --allow-public to override.\n')
    process.exitCode = 1
    return
  }

  mkdirSync(config.dataDir, { recursive: true })
  mkdirSync(config.logDir, { recursive: true })
  if (config.dumpRequestsTo) mkdirSync(path.dirname(path.resolve(config.dumpRequestsTo)), { recursive: true })

  const logger = new PluginLogger({
    level: config.logLevel,
    dir: config.logDir,
    maxBytes: 512 * 1024,
    maxFiles: 5,
    maxAgeDays: DEFAULT_LOG_MAX_AGE_DAYS,
    secrets: [config.apiKey, config.upstreamApiKey],
    ...(config.logLevel === 'debug' ? { mirror: (line: string) => process.stderr.write(`${line}\n`) } : {}),
  })

  const project = config.project || projectIdentityFor(config.projectDir) || 'global'
  const recipe = {
    baseUrl: config.baseUrl,
    apiKey: config.upstreamApiKey,
    userAgent: config.userAgent,
    client: config.client,
    project,
    extraHeaders: config.extraHeaders,
  }

  const pool = new ProxyPool(config.proxies, { cooldownMs: config.proxyCooldownMs })
  const catalog = new FreeModelCatalog({
    includeDeprecated: config.includeDeprecated,
    extraModels: config.extraModels,
    pool,
    dispatcherFor,
    refreshIntervalMs: config.refreshIntervalMs,
    cachePath: path.join(config.dataDir, 'catalog-v2.json'),
    ...(config.catalogUrl ? { catalogUrl: config.catalogUrl } : {}),
  }, logger)

  let bunFetch: typeof fetch | undefined
  if (config.bunTransport) {
    try {
      if (await bunTransportAvailable()) {
        bunFetch = await createBunFetch({ timeoutMs: config.timeoutMs })
      } else {
        const reason = bunTransportError()
        logger.warn('gateway', 'wreq-js is not installed; the free lane will likely reject plain-fetch requests with FreeUsageLimitError', reason ? { reason } : {})
        if (reason) process.stderr.write(`wreq-js unavailable: ${reason}\n`)
      }
    } catch (error) {
      logger.warn('gateway', 'Bun-shaped transport unavailable; falling back to fetch', {
        error: error instanceof Error ? error.message : 'unknown',
      })
    }
  }

  const sessions = new SessionRegistry({ environmentBlock: environmentFor(config.projectDir) })
  const deps: GatewayDeps = {
    config,
    catalog,
    pool,
    logger,
    recipe,
    sessions,
    ...(bunFetch ? { bunFetch } : {}),
  }

  const server = createGatewayServer(deps)
  catalog.start()

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => resolve())
  })

  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : config.port
  const base = `http://${config.host}:${port}/v1`
  process.stdout.write(
    `opencode-local-gateway ${GATEWAY_VERSION}\n` +
    `  listening   ${base}\n` +
    `  models      ${base}/models\n` +
    `  chat        ${base}/chat/completions\n` +
    `  upstream    ${config.baseUrl}\n` +
    `  auth        ${config.apiKey ? 'bearer token required' : 'none (loopback only)'}\n` +
    `  egress      ${config.proxies.length ? config.proxies.join(' -> ') : 'direct'}\n` +
    `  transport   ${bunFetch ? 'bun/wreq' : 'fetch'}\n` +
    `  logs        ${config.logDir}\n`,
  )
  logger.info('gateway', 'started', { summary: describeConfig(config), port })

  let closing = false
  const shutdown = (signal: string): void => {
    if (closing) return
    closing = true
    process.stdout.write(`\nshutting down (${signal})\n`)
    catalog.dispose()
    server.close(() => { void finish() })
    setTimeout(() => { void finish() }, 3000).unref?.()
  }
  const finish = async (): Promise<void> => {
    try {
      if (bunFetch && typeof (bunFetch as { close?: () => Promise<void> }).close === 'function') {
        await (bunFetch as { close?: () => Promise<void> }).close?.()
      }
      await clearDispatchers()
    } finally {
      process.exit(0)
    }
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

void main().catch((error: unknown) => {
  process.stderr.write(`fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
})
