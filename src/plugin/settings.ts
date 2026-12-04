/**
 * Plugin settings, persisted in the host-provided data directory.
 *
 * The provider entry in plugin.json points at a fixed loopback address, so a
 * non-default port also requires the user to edit that provider's Base URL.
 * The config page states the address to paste in.
 */

import fsp from 'node:fs/promises'
import {
  DATA_DIR,
  DEFAULT_PORT,
  DEFAULT_UPSTREAM,
  GATEWAY_DIR,
  GATEWAY_LOG_DIR,
  SETTINGS_FILE,
} from './env.js'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface Settings {
  /** Start the gateway together with the app. */
  autoStart: boolean
  /** Local listen port. */
  port: number
  /** Upstream OpenAI-compatible base URL. */
  upstream: string
  /** Comma-separated proxy list: http(s)://, socks5(h):// or "direct". */
  proxy: string
  logLevel: LogLevel
}

const DEFAULT_SETTINGS: Settings = {
  autoStart: true,
  port: DEFAULT_PORT,
  upstream: DEFAULT_UPSTREAM,
  proxy: '',
  logLevel: 'info',
}

const PROXY_PATTERN = /^(https?|socks5h?):\/\/\S+$/i

/** Returns an error message for an unusable proxy list, or null when valid. */
export function validateProxy(value: string): string | null {
  const items = value.split(',').map((item) => item.trim()).filter(Boolean)
  for (const item of items) {
    if (item === 'direct') continue
    if (!PROXY_PATTERN.test(item)) return `无法识别的代理地址：${item}`
  }
  return null
}

export function normalizeUpstream(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

/** Returns an error message for an unusable upstream base URL, or null. */
export function validateUpstream(value: string): string | null {
  const url = normalizeUpstream(value)
  if (!url) return '上游地址不能为空'
  if (!/^https?:\/\//i.test(url)) return '上游地址需以 http:// 或 https:// 开头'
  try {
    const parsed = new URL(url)
    if (!parsed.hostname) return '上游地址缺少主机名'
  } catch {
    return '上游地址不是有效的 URL'
  }
  return null
}

/** Parses a listen port; null when out of range or not an integer. */
export function parsePort(value: unknown): number | null {
  const port = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) return null
  return port
}

export function validatePort(value: unknown): string | null {
  return parsePort(value) === null ? '端口需为 1024–65535 的整数' : null
}

export async function ensureDirs(): Promise<void> {
  for (const dir of [DATA_DIR, GATEWAY_DIR, GATEWAY_LOG_DIR]) {
    await fsp.mkdir(dir, { recursive: true })
  }
}

export async function loadSettings(): Promise<Settings> {
  try {
    const raw = await fsp.readFile(SETTINGS_FILE, 'utf8')
    const parsed = JSON.parse(raw) as Partial<Settings>
    const upstream = typeof parsed.upstream === 'string' ? normalizeUpstream(parsed.upstream) : ''
    return {
      autoStart: parsed.autoStart !== false,
      port: parsePort(parsed.port) ?? DEFAULT_PORT,
      upstream: !validateUpstream(upstream) ? upstream : DEFAULT_UPSTREAM,
      proxy: typeof parsed.proxy === 'string' ? parsed.proxy.trim() : '',
      logLevel: parsed.logLevel === 'debug' || parsed.logLevel === 'warn' || parsed.logLevel === 'error'
        ? parsed.logLevel
        : 'info',
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const current = await loadSettings()
  const next: Settings = { ...current, ...patch }
  next.autoStart = next.autoStart !== false
  next.port = parsePort(next.port) ?? DEFAULT_PORT
  const upstream = typeof next.upstream === 'string' ? normalizeUpstream(next.upstream) : ''
  next.upstream = !validateUpstream(upstream) ? upstream : DEFAULT_UPSTREAM
  next.proxy = typeof next.proxy === 'string' ? next.proxy.trim() : ''
  if (next.logLevel !== 'debug' && next.logLevel !== 'warn' && next.logLevel !== 'error') next.logLevel = 'info'
  await ensureDirs()
  await fsp.writeFile(SETTINGS_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

export async function ensureSettings(): Promise<Settings> {
  await ensureDirs()
  return loadSettings()
}
