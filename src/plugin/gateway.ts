/**
 * Gateway supervisor.
 *
 * The OpenAI-compatible server itself is bundled to `dist/gateway.cjs` and runs
 * as a child process: it owns its own lifecycle (`process.exit` on shutdown),
 * and isolating it keeps a gateway crash from taking the plugin runtime down.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { hostCall } from '@jieapi/plugin-sdk'
import {
  DEFAULT_PORT,
  DEFAULT_UPSTREAM,
  GATEWAY_DIR,
  GATEWAY_ENTRY,
  GATEWAY_LOG_DIR,
  HOST,
  LOCAL_API_KEY,
  LOG_FILE,
  LOG_TAIL_CHARS,
  MANIFEST_PORT,
  MAX_LOG_BYTES,
  MIN_NODE_MAJOR,
  PROVIDER_ID,
  ROOT,
  UPSTREAM_KEY_SECRET,
  baseUrlFor,
  delay,
  errorText,
} from './env.js'
import { ensureSettings, type Settings } from './settings.js'
import { resetModels, rt } from './state.js'

const MODEL_CACHE_TTL = 60_000
const READY_TIMEOUT_MS = 25_000

export function log(message: string): void {
  process.stderr.write(`[opencode-gateway] ${message}\n`)
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '')
}

function appendLog(chunk: string): void {
  const text = stripAnsi(chunk)
  rt.logTail = (rt.logTail + text).slice(-LOG_TAIL_CHARS)
  try {
    fs.appendFileSync(LOG_FILE, text)
  } catch { /* a log write must never break the service */ }
}

async function rotateLog(): Promise<void> {
  try {
    const stat = await fsp.stat(LOG_FILE)
    if (stat.size > MAX_LOG_BYTES) await fsp.writeFile(LOG_FILE, '', 'utf8')
  } catch { /* missing file is fine */ }
}

async function tailLog(maxBytes: number): Promise<string> {
  try {
    const stat = await fsp.stat(LOG_FILE)
    const start = Math.max(0, stat.size - maxBytes)
    const length = stat.size - start
    if (length <= 0) return ''
    const handle = await fsp.open(LOG_FILE, 'r')
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, start)
    await handle.close()
    return stripAnsi(buffer.toString('utf8'))
  } catch {
    return rt.logTail
  }
}

interface ProbeResult {
  ok: boolean
  status: number
  body: string
  error?: string
}

function probe(pathname: string, timeoutMs: number): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: HOST,
        port: rt.port || DEFAULT_PORT,
        path: pathname,
        method: 'GET',
        headers: {
          authorization: `Bearer ${LOCAL_API_KEY}`,
          // Keep the plugin's own model refresh out of the traffic counter.
          'x-ocg-internal': '1',
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          if (body.length < 262_144) body += chunk
        })
        res.on('end', () => resolve({ ok: res.statusCode === 200, status: res.statusCode ?? 0, body }))
      },
    )
    req.on('timeout', () => req.destroy(new Error('health probe timeout')))
    req.on('error', (error) => resolve({ ok: false, status: 0, body: '', error: errorText(error) }))
    req.end()
  })
}

/** True when nothing is listening on the port (ECONNREFUSED). */
function portFree(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port })
    let settled = false
    const done = (free: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(free)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(false))
    socket.once('timeout', () => done(false))
    socket.once('error', (error: Error) => done((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'))
  })
}

async function waitPortFree(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await portFree(port, 400)) return true
    await delay(200)
  }
  return false
}

/**
 * Kills gateway processes started from this plugin directory.
 *
 * An orphan can survive when the host SIGKILLs the plugin runtime; it then holds
 * the fixed port and every restart reports EADDRINUSE. Matching the child
 * command line keeps the cleanup scoped to this plugin instead of whatever else
 * happens to listen on the port.
 */
function killStrayGateways(): number[] {
  if (process.platform !== 'linux') return []
  let entries: string[] = []
  try { entries = fs.readdirSync('/proc') } catch { return [] }
  const pids: number[] = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid === process.pid) continue
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      // Match the current entry path or the shared data dir: an orphan from a
      // previous plugin version lives under a different directory.
      if (!cmdline.includes(GATEWAY_ENTRY) && !cmdline.includes(GATEWAY_DIR)) continue
      process.kill(pid, 'SIGKILL')
      pids.push(pid)
    } catch { /* gone, or not ours */ }
  }
  return pids
}

/** Frees the port from our own orphan first; only foreign listeners are fatal. */
async function ensurePortAvailable(port: number): Promise<void> {
  if (await portFree(port, 600)) return

  const killed = killStrayGateways()
  if (killed.length > 0) {
    appendLog(`\n清理残留网关进程：${killed.join(', ')}\n`)
    if (await waitPortFree(port, 4000)) return
  }

  const health = await probe('/healthz', 800)
  if (health.ok && health.body.includes('"status":"ok"') && health.body.includes('"version"')) {
    throw new Error(`端口 ${port} 被本插件残留的网关占用，自动结束失败；请在容器里手动结束该进程`)
  }
  throw new Error(`端口 ${port} 已被其他服务占用，请在插件页换一个端口`)
}

async function fetchModels(force: boolean): Promise<string[]> {
  if (!force && Date.now() - rt.modelsAt < MODEL_CACHE_TTL) return rt.models
  const result = await probe('/v1/models', 4000)
  if (!result.ok) return rt.models
  try {
    const parsed = JSON.parse(result.body) as { data?: Array<{ id?: unknown }> }
    const models = Array.isArray(parsed.data)
      ? parsed.data.map((item) => item?.id).filter((id): id is string => typeof id === 'string')
      : []
    rt.models = models
    rt.modelsAt = Date.now()
  } catch { /* keep the previous list */ }
  return rt.models
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时`)), ms)
    timer.unref?.()
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** Reads the optional upstream API key from the host's encrypted store. */
export async function readUpstreamKey(): Promise<string> {
  try {
    const result = await withTimeout(
      hostCall('host.secrets.get', { key: UPSTREAM_KEY_SECRET }),
      5000,
      '读取上游密钥',
    )
    const value = typeof result?.value === 'string' ? result.value.trim() : ''
    rt.hasUpstreamKey = value.length > 0
    return value
  } catch {
    // Missing secret or an older host: use the free lane.
    rt.hasUpstreamKey = false
    return ''
  }
}

/** Stores (or clears, with an empty value) the upstream API key. */
export async function saveUpstreamKey(value: string): Promise<void> {
  const trimmed = value.trim()
  if (trimmed) {
    await withTimeout(
      hostCall('host.secrets.set', { key: UPSTREAM_KEY_SECRET, value: trimmed }),
      5000,
      '保存上游密钥',
    )
  } else {
    await withTimeout(
      hostCall('host.secrets.delete', { key: UPSTREAM_KEY_SECRET }),
      5000,
      '清除上游密钥',
    )
  }
  rt.hasUpstreamKey = trimmed.length > 0
}

/** The host reports this when the user deleted the plugin's provider entry. */
function isProviderMissing(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && (error as { code?: unknown }).code === 'PROVIDER_NOT_FOUND'
}

/** The provider entry needs a key even though the gateway only listens on loopback. */
export async function syncProviderKey(): Promise<boolean> {
  try {
    await withTimeout(
      hostCall('host.providers.setApiKey', { providerId: PROVIDER_ID, apiKey: LOCAL_API_KEY }),
      5000,
      '设置提供商密钥',
    )
    rt.providerState = 'ok'
    return true
  } catch (error) {
    if (isProviderMissing(error)) rt.providerState = 'missing'
    log(`setApiKey failed: ${errorText(error)}`)
    return false
  }
}

/** Publish the current model list so the provider picker is populated. */
export async function syncProviderModels(force = false): Promise<{ added: number; total: number }> {
  const models = await fetchModels(force)
  if (models.length === 0) return { added: 0, total: 0 }
  let existing: string[] = []
  try {
    const result = await withTimeout(
      hostCall('host.providers.listModels', { providerId: PROVIDER_ID }),
      5000,
      '读取提供商模型',
    )
    existing = Array.isArray(result?.models) ? result.models : []
  } catch (error) {
    if (isProviderMissing(error)) rt.providerState = 'missing'
    log(`listModels failed: ${errorText(error)}`)
  }
  const have = new Set(existing)
  let added = 0
  for (const model of models) {
    if (have.has(model)) continue
    try {
      await withTimeout(
        hostCall('host.providers.addModel', { providerId: PROVIDER_ID, model }),
        5000,
        '写入提供商模型',
      )
      added += 1
    } catch (error) {
      if (isProviderMissing(error)) rt.providerState = 'missing'
      log(`addModel failed (${model}): ${errorText(error)}`)
      break
    }
  }
  return { added, total: models.length }
}

let versionCache: string | undefined

export function pluginVersion(): string {
  if (versionCache !== undefined) return versionCache
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8')) as { version?: unknown }
    versionCache = typeof raw.version === 'string' ? raw.version : '0.0.0'
  } catch {
    versionCache = '0.0.0'
  }
  return versionCache
}

function nodeMajor(): number {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10)
  return Number.isFinite(major) ? major : 0
}

export interface StatusPayload {
  state: string
  phase: string
  running: boolean
  pid: number | null
  baseUrl: string
  port: number
  configuredPort: number
  manifestPort: number
  /** Address the last provider request was sent to, read from its Host header. */
  observedUrl: string | null
  addressMatches: boolean
  servedRequests: number
  upstream: string
  activeUpstream: string
  freeUpstream: string
  hasUpstreamKey: boolean
  pendingRestart: boolean
  providerMissing: boolean
  version: string
  node: string
  nodeOk: boolean
  entryExists: boolean
  transport: string | null
  modelCount: number
  models: string[]
  autoStart: boolean
  proxy: string
  logLevel: string
  uptimeMs: number
  health: string | null
  lastError: string | null
  logTail: string
}

export async function statusPayload(): Promise<StatusPayload> {
  const settings = await ensureSettings()
  // Never block a status poll on the secret store; the next poll sees the result.
  if (rt.hasUpstreamKey === null) void readUpstreamKey()
  const running = !!(rt.child && rt.child.exitCode === null)
  const port = running ? rt.port || settings.port : settings.port
  const activeUpstream = running ? rt.upstream || settings.upstream : settings.upstream
  let health: string | null = null
  if (running) {
    const result = await probe('/healthz', 1500)
    health = result.ok ? 'ok' : result.error ?? `HTTP ${result.status}`
    if (result.ok) {
      try {
        const parsed = JSON.parse(result.body) as { requests?: unknown; lastHost?: unknown }
        if (typeof parsed.requests === 'number') rt.servedRequests = parsed.requests
        if (typeof parsed.lastHost === 'string') rt.observedHost = parsed.lastHost
      } catch { /* not our gateway */ }
      await fetchModels(false)
    }
  }
  return {
    state: running ? (rt.phase === 'starting' ? 'starting' : 'running') : rt.phase === 'error' ? 'error' : 'stopped',
    phase: rt.phase,
    running,
    pid: running ? rt.child?.pid ?? null : null,
    baseUrl: baseUrlFor(port),
    port,
    configuredPort: settings.port,
    manifestPort: MANIFEST_PORT,
    observedUrl: rt.observedHost ? `http://${rt.observedHost}/v1` : null,
    // Traffic is proof: if the provider points elsewhere, nothing reaches us.
    addressMatches: port === MANIFEST_PORT || (running && rt.servedRequests > 0),
    servedRequests: rt.servedRequests,
    upstream: settings.upstream,
    activeUpstream,
    freeUpstream: DEFAULT_UPSTREAM,
    hasUpstreamKey: rt.hasUpstreamKey === true,
    pendingRestart: running && (port !== settings.port || activeUpstream !== settings.upstream),
    providerMissing: rt.providerState === 'missing',
    version: pluginVersion(),
    node: process.versions.node,
    nodeOk: nodeMajor() >= MIN_NODE_MAJOR,
    entryExists: fs.existsSync(GATEWAY_ENTRY),
    transport: rt.transport,
    modelCount: rt.models.length,
    models: rt.models.slice(0, 30),
    autoStart: settings.autoStart,
    proxy: settings.proxy,
    logLevel: settings.logLevel,
    uptimeMs: running && rt.startedAt ? Date.now() - rt.startedAt : 0,
    health,
    lastError: rt.lastError,
    logTail: await tailLog(6000),
  }
}

function buildArgs(settings: Settings): string[] {
  const args = [
    GATEWAY_ENTRY,
    '--host', HOST,
    '--port', String(settings.port),
    // No --api-key: the host does not consistently attach provider credentials
    // (model listing in particular), and a constant shipped in the package is
    // not a security boundary. The listener stays on loopback.
    '--base-url', settings.upstream,
    '--data-dir', GATEWAY_DIR,
    '--log-dir', GATEWAY_LOG_DIR,
    '--log-level', settings.logLevel,
    '--timeout-ms', '600000',
  ]
  if (settings.proxy.trim()) args.push('--proxy', settings.proxy.trim())
  return args
}

/** Child environment without inherited OCG_* overrides from the host shell. */
function childEnv(upstreamKey: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('OCG_')) env[key] = value
  }
  // Avoid putting the credential on the command line; cli.ts reads the env var.
  if (upstreamKey) env.OCG_UPSTREAM_KEY = upstreamKey
  return env
}

export async function startService(): Promise<{ ok: true; alreadyRunning?: boolean; status: StatusPayload }> {
  if (rt.child && rt.child.exitCode === null) {
    return { ok: true, alreadyRunning: true, status: await statusPayload() }
  }
  const settings = await ensureSettings()
  if (!fs.existsSync(GATEWAY_ENTRY)) {
    rt.phase = 'error'
    rt.lastError = '插件不完整：缺少 dist/gateway.cjs，请重新构建或重装插件'
    throw new Error(rt.lastError)
  }
  if (nodeMajor() < MIN_NODE_MAJOR) {
    rt.phase = 'error'
    rt.lastError = `容器内 Node ${process.versions.node} 版本过低，网关需要 Node ${MIN_NODE_MAJOR}+`
    throw new Error(rt.lastError)
  }

  const upstreamKey = await readUpstreamKey()
  await rotateLog()
  // Publish the key first: if the child fails to start, requests fail on
  // connection instead of looking like an auth problem.
  void syncProviderKey()
  rt.port = settings.port
  rt.upstream = settings.upstream
  rt.servedRequests = 0
  rt.observedHost = ''

  try {
    await ensurePortAvailable(settings.port)
  } catch (error) {
    rt.desiredRunning = false
    rt.phase = 'error'
    rt.lastError = errorText(error)
    throw error
  }

  rt.desiredRunning = true
  rt.restartAttempts = 0
  rt.phase = 'starting'
  rt.lastError = null
  rt.transport = null
  rt.startedAt = Date.now()
  appendLog(`\n=== start ${new Date().toISOString()} ===\n`)

  const child = spawn(process.execPath, buildArgs(settings), {
    cwd: ROOT,
    env: childEnv(upstreamKey),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  rt.child = child

  const capture = (chunk: Buffer): void => {
    const text = chunk.toString('utf8')
    appendLog(text)
    if (/transport\s+bun\/wreq/.test(text)) rt.transport = 'bun/wreq'
    else if (/transport\s+fetch/.test(text)) rt.transport = 'fetch'
  }
  child.stdout?.on('data', capture)
  child.stderr?.on('data', capture)

  child.on('error', (error) => {
    rt.lastError = `启动失败：${errorText(error)}`
    rt.phase = 'error'
    log(rt.lastError)
  })

  child.on('exit', (code, signal) => {
    log(`gateway exited code=${code} signal=${signal ?? '-'}`)
    rt.child = null
    rt.startedAt = 0
    resetModels()
    if (rt.phase !== 'stopped') rt.phase = code === 0 ? 'stopped' : 'error'
    if (rt.desiredRunning && rt.restartAttempts < 3) {
      rt.restartAttempts += 1
      const attempt = rt.restartAttempts
      rt.lastError = `网关退出（code=${code ?? '-'}），3 秒后第 ${attempt} 次自动重启`
      const timer = setTimeout(() => {
        if (rt.desiredRunning) {
          void startService().catch((error: unknown) => { rt.lastError = errorText(error) })
        }
      }, 3000)
      timer.unref?.()
    }
  })

  const deadline = Date.now() + READY_TIMEOUT_MS
  let ready = false
  while (Date.now() < deadline) {
    await delay(600)
    if (!rt.child) break
    const result = await probe('/healthz', 2000)
    // A foreign process on the same port may answer 200; require our payload.
    if (result.ok && result.body.includes('"status":"ok"')) { ready = true; break }
  }

  if (!ready) {
    // Do not leave a half-started child holding the port.
    rt.desiredRunning = false
    try { child.kill('SIGTERM') } catch { /* already gone */ }
    rt.phase = 'error'
    if (rt.logTail.includes('EADDRINUSE')) {
      rt.lastError = `端口 ${settings.port} 在启动瞬间被占用，请重试或换一个端口`
    } else if (rt.child) {
      rt.lastError = `网关 ${READY_TIMEOUT_MS / 1000} 秒内未就绪`
    } else {
      rt.lastError = `网关进程已退出，检查端口 ${settings.port} 或上游地址 ${settings.upstream}`
    }
    throw new Error(rt.lastError)
  }

  rt.phase = 'running'
  rt.restartAttempts = 0
  await fetchModels(true)
  void syncProviderModels(false).catch(() => undefined)
  log(`gateway ready on ${baseUrlFor(settings.port)}, models=${rt.models.length}`)
  return { ok: true, status: await statusPayload() }
}

export async function stopService(): Promise<{ ok: true; status: StatusPayload }> {
  rt.desiredRunning = false
  resetModels()
  rt.transport = null
  rt.servedRequests = 0
  rt.observedHost = ''
  const child = rt.child
  if (!child) {
    rt.phase = 'stopped'
    rt.startedAt = 0
    return { ok: true, status: await statusPayload() }
  }
  await new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    child.once('exit', finish)
    try { child.kill('SIGTERM') } catch { /* already gone */ }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      finish()
    }, 4000)
    timer.unref?.()
  })
  rt.child = null
  rt.phase = 'stopped'
  rt.startedAt = 0
  return { ok: true, status: await statusPayload() }
}

export async function restartService(): Promise<{ ok: true; status: StatusPayload }> {
  await stopService()
  await delay(400)
  return startService()
}

/** Last-resort cleanup when the host recycles the plugin process. */
export function killChildSync(): void {
  const child = rt.child
  if (!child) return
  try { child.kill('SIGKILL') } catch { /* already gone */ }
  rt.child = null
}
