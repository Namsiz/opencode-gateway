/**
 * Paths and constants for the AiCode plugin runtime.
 *
 * The host starts `node dist/main.js` with the plugin install directory as the
 * working directory and injects `AICODE_DATA_DIR` for persistent state. Both
 * are used as-is; nothing is written outside the data directory.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function resolveRoot(): string {
  const cwd = process.cwd()
  if (fs.existsSync(path.join(cwd, 'plugin.json'))) return cwd
  // Sideload/debug from inside the package: the runtime lives in <root>/dist.
  const parent = path.resolve(cwd, '..')
  if (fs.existsSync(path.join(parent, 'plugin.json'))) return parent
  return cwd
}

export const ROOT = resolveRoot()

export const DATA_DIR = process.env.AICODE_DATA_DIR
  || path.join(os.homedir(), '.aicode', 'plugins', 'data', 'namsiz.opencode-gateway')

export const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json')
export const LOG_FILE = path.join(DATA_DIR, 'gateway.log')
export const GATEWAY_DIR = path.join(DATA_DIR, 'gateway')
export const GATEWAY_LOG_DIR = path.join(GATEWAY_DIR, 'logs')
export const GATEWAY_ENTRY = path.join(ROOT, 'dist', 'gateway.cjs')

export const HOST = '127.0.0.1'

/**
 * The provider port comes from plugin.json, so changing the manifest address is
 * the only edit needed for a different permanent default.
 */
function readManifestPort(): number {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8')) as {
      contributes?: { providers?: Array<{ baseUrl?: unknown }> }
    }
    const baseUrl = raw.contributes?.providers?.[0]?.baseUrl
    if (typeof baseUrl === 'string') {
      const parsed = new URL(baseUrl)
      const port = Number(parsed.port)
      if (Number.isInteger(port) && port > 0) return port
    }
  } catch { /* fall through */ }
  return 5200
}

export const MANIFEST_PORT = readManifestPort()
export const DEFAULT_PORT = MANIFEST_PORT
export const DEFAULT_UPSTREAM = 'https://opencode.ai/inference/v1'

/** Encrypted host secret holding the optional upstream API key. */
export const UPSTREAM_KEY_SECRET = 'upstream-api-key'

export function baseUrlFor(port: number): string {
  return `http://${HOST}:${port}/v1`
}

/** Fixed loopback token: keeps other apps on the device off the free lane. */
export const LOCAL_API_KEY = 'ocg-local'

/** Must match `contributes.providers[].id` in plugin.json. */
export const PROVIDER_ID = 'opencode'

/** Keep the on-disk log bounded; the page only ever shows the tail. */
export const MAX_LOG_BYTES = 512 * 1024
export const LOG_TAIL_CHARS = 8000

/** The gateway needs AbortSignal.any and undici 7, both available from Node 20. */
export const MIN_NODE_MAJOR = 20

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}
