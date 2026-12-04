/**
 * AiCode plugin entry.
 *
 * Capabilities (see plugin.json):
 *  - `app.started` hook: start the bundled gateway when autoStart is on.
 *  - tools: status / restart / models.
 *  - config page: start, stop, restart, autoStart, proxy, log tail.
 */

import { definePlugin, type PluginHandler } from '@jieapi/plugin-sdk'
import { installReport, probeDeps, startInstall } from './deps.js'
import {
  killChildSync,
  log,
  restartService,
  saveUpstreamKey,
  startService,
  statusPayload,
  stopService,
  syncProviderModels,
} from './gateway.js'
import {
  ensureSettings,
  normalizeUpstream,
  parsePort,
  saveSettings,
  validatePort,
  validateProxy,
  validateUpstream,
  type Settings,
} from './settings.js'

process.on('uncaughtException', (error) => {
  process.stderr.write(`[opencode-gateway] uncaught: ${String(error?.stack ?? error)}\n`)
})
process.on('unhandledRejection', (error) => {
  process.stderr.write(`[opencode-gateway] unhandled: ${String((error as Error)?.message ?? error)}\n`)
})
process.on('exit', killChildSync)
process.on('SIGTERM', () => {
  killChildSync()
  process.exit(0)
})

function errorPayload(error: unknown): { ok: false; error: string } {
  const message = error instanceof Error ? error.message : String(error)
  log(`handler failed: ${message}`)
  return { ok: false, error: message }
}

const handlers: Record<string, PluginHandler> = {
  'hooks.boot': async () => {
    try {
      const settings = await ensureSettings()
      if (!settings.autoStart) return { logs: ['autoStart 已关闭，跳过自启动'] }
      await startService()
      return { logs: [`网关已启动：${(await statusPayload()).baseUrl}`] }
    } catch (error) {
      return { logs: [`自启动失败：${error instanceof Error ? error.message : String(error)}`] }
    }
  },

  'tools.status': async () => statusPayload(),

  'tools.restart': async () => {
    try {
      return await restartService()
    } catch (error) {
      return errorPayload(error)
    }
  },

  'tools.models': async () => {
    try {
      const result = await syncProviderModels(true)
      return { ...result, models: (await statusPayload()).models }
    } catch (error) {
      return errorPayload(error)
    }
  },

  'ui.status': async () => statusPayload(),

  'ui.deps': async () => probeDeps(),

  'ui.installStart': async () => startInstall(),

  'ui.installStatus': async () => installReport(),

  'ui.start': async () => {
    try {
      return await startService()
    } catch (error) {
      return errorPayload(error)
    }
  },

  'ui.stop': async () => stopService(),

  'ui.restart': async () => {
    try {
      return await restartService()
    } catch (error) {
      return errorPayload(error)
    }
  },

  'ui.models': async () => {
    try {
      return await syncProviderModels(true)
    } catch (error) {
      return errorPayload(error)
    }
  },

  'ui.save': async (args) => {
    const status = await statusPayload()
    const patch: Partial<Settings> = {}

    if (args?.autoStart !== undefined) patch.autoStart = args.autoStart === true

    if (args?.proxy !== undefined) {
      const proxy = String(args.proxy).trim()
      const problem = validateProxy(proxy)
      if (problem) return { ok: false, error: problem, status }
      patch.proxy = proxy
    }

    if (args?.upstream !== undefined) {
      const upstream = normalizeUpstream(String(args.upstream))
      const problem = validateUpstream(upstream)
      if (problem) return { ok: false, error: problem, status }
      patch.upstream = upstream
    }

    if (args?.port !== undefined) {
      const problem = validatePort(args.port)
      if (problem) return { ok: false, error: problem, status }
      patch.port = parsePort(args.port) as number
    }

    const previous = await ensureSettings()
    const next = await saveSettings(patch)

    let keyChanged = false
    if (args?.clearUpstreamKey === true) {
      try {
        await saveUpstreamKey('')
        keyChanged = true
      } catch (error) {
        return { ok: false, error: `清除上游 Key 失败：${error instanceof Error ? error.message : String(error)}`, status }
      }
    } else if (typeof args?.upstreamKey === 'string' && args.upstreamKey.trim()) {
      try {
        await saveUpstreamKey(args.upstreamKey.trim())
        keyChanged = true
      } catch (error) {
        return { ok: false, error: `保存上游 Key 失败：${error instanceof Error ? error.message : String(error)}`, status }
      }
    }

    const restartRequired = status.running && (
      previous.port !== next.port
      || previous.upstream !== next.upstream
      || previous.proxy !== next.proxy
      || keyChanged
    )
    return {
      ok: true,
      restartRequired,
      status: await statusPayload(),
    }
  },
}

definePlugin({ handlers })
