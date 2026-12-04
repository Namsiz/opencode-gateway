/** Gateway configuration: CLI flags and OCG_* environment variables. */

import os from 'node:os'
import path from 'node:path'
import { DEFAULT_PROTOCOL_USER_AGENT } from './upstream/opencode-protocol.js'

export type ToolMode = 'full' | 'lean' | 'auto'

export interface GatewayConfig {
  /** Listen address. Defaults to loopback: the gateway is a personal proxy, not a public service. */
  host: string
  port: number
  /** Bearer token required from local clients; empty disables authentication. */
  apiKey: string
  /** Send permissive CORS headers so browser-based clients can call the gateway. */
  cors: boolean
  /** OpenAI-compatible upstream base, e.g. https://opencode.ai/inference/v1 */
  baseUrl: string
  /** Credential sent upstream; the signed-out official client uses the sentinel `public`. */
  upstreamApiKey: string
  userAgent: string
  client: string
  /** `x-opencode-project`; empty derives it from `projectDir`. */
  project: string
  /** Working directory used to derive the official project id. */
  projectDir: string
  requestIdHeader: boolean
  toolStrict: boolean
  minOutputTokens: number
  tracing: boolean
  extraHeaders: Record<string, string>
  proxies: string[]
  proxyCooldownMs: number
  timeoutMs: number
  refreshIntervalMs: number
  includeDeprecated: boolean
  extraModels: string[]
  /** Total retained image base64 bytes per request before images are downgraded to text. */
  maxImageBytes: number
  /** Client request body ceiling. */
  maxRequestBytes: number
  logLevel: 'debug' | 'info' | 'warn' | 'error' | 'off'
  dataDir: string
  logDir: string
  bunTransport: boolean
  toolMode: ToolMode
  /** Diagnostic: append every wire request body to this JSONL file. Off by default. */
  dumpRequestsTo: string
  /** Test hook: override the model registry URL. */
  catalogUrl?: string
}

export const DEFAULT_BASE_URL = 'https://opencode.ai/inference/v1'
export const DEFAULT_PORT = 8787

export function defaultDataDir(): string {
  return process.env.OCG_DATA_DIR || path.join(process.cwd(), '.ocg')
}

export function defaultConfig(): GatewayConfig {
  const dataDir = defaultDataDir()
  return {
    host: '127.0.0.1',
    port: DEFAULT_PORT,
    apiKey: '',
    cors: false,
    baseUrl: DEFAULT_BASE_URL,
    upstreamApiKey: 'public',
    userAgent: DEFAULT_PROTOCOL_USER_AGENT,
    client: 'cli',
    project: '',
    projectDir: process.cwd(),
    requestIdHeader: false,
    toolStrict: true,
    minOutputTokens: 32_000,
    tracing: true,
    extraHeaders: {},
    proxies: [],
    proxyCooldownMs: 60_000,
    timeoutMs: 600_000,
    refreshIntervalMs: 5 * 60_000,
    includeDeprecated: false,
    extraModels: [],
    maxImageBytes: 8_000_000,
    maxRequestBytes: 64 * 1024 * 1024,
    logLevel: 'info',
    dataDir,
    logDir: path.join(dataDir, 'logs'),
    bunTransport: true,
    toolMode: 'auto',
    dumpRequestsTo: '',
  }
}

/** Parse `KEY=VALUE` pairs used by `--header` and OCG_EXTRA_HEADERS. */
export function parseHeaderPairs(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of raw.split(/[\n,]/)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const at = trimmed.indexOf('=')
    if (at <= 0) continue
    const name = trimmed.slice(0, at).trim()
    const value = trimmed.slice(at + 1).trim()
    if (!name || !/^[A-Za-z0-9-]+$/.test(name)) continue
    out[name.toLowerCase()] = value
  }
  return out
}

export function expandHome(value: string): string {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2))
  return value
}

/** Human-readable one-line summary without secrets. */
export function describeConfig(config: GatewayConfig): string {
  const auth = config.apiKey ? 'api-key required' : 'no api-key (loopback only)'
  return `${config.host}:${config.port} -> ${config.baseUrl} | ${auth} | tools=${config.toolMode} | egress=${
    config.proxies.length ? config.proxies.length + ' configured' : 'direct'
  } | transport=${config.bunTransport ? 'bun/wreq (fallback fetch)' : 'fetch'} | cors=${config.cors ? 'on' : 'off'}`
}
