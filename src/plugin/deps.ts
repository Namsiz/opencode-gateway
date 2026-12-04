/**
 * Dependency diagnostics and a manual npm fallback.
 *
 * The host's own "prepare dependencies" step is opaque: when npm fails there is
 * no message in the plugin UI. This module probes `wreq-js` from the plugin
 * directory, keeps the real load error, and can install it directly with npm
 * (mirror first, then the official registry).
 *
 * Installation runs in the background: a cold npm install can take minutes,
 * which is longer than the host's 120 s tool timeout, so the page starts it and
 * polls `ui.installStatus` instead of awaiting one long call.
 */

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { ROOT, errorText } from './env.js'

const requireFromPlugin = createRequire(path.join(ROOT, 'dist', 'main.cjs'))

const REGISTRIES = ['https://registry.npmmirror.com', 'https://registry.npmjs.org']
const REGISTRY_TIMEOUT_MS = 150_000
const MAX_OUTPUT = 12_000

export interface DepsReport {
  dir: string
  nodeModules: boolean
  wreqResolved: string | null
  wreqVersion: string | null
  wreqError: string | null
  npm: string | null
  npmError: string | null
  node: string
  platform: string
  arch: string
}

export interface InstallReport {
  running: boolean
  done: boolean
  ok: boolean
  output: string
  registry: string | null
}

const install: InstallReport = {
  running: false,
  done: false,
  ok: false,
  output: '',
  registry: null,
}

function npmBin(): string {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm'
}

function wreqVersionOf(resolved: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(path.dirname(resolved), '..', 'package.json'), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

export function probeDeps(): DepsReport {
  let wreqResolved: string | null = null
  let wreqVersion: string | null = null
  let wreqError: string | null = null

  try {
    wreqResolved = requireFromPlugin.resolve('wreq-js')
  } catch (error) {
    wreqError = errorText(error)
  }

  if (wreqResolved) {
    wreqVersion = wreqVersionOf(wreqResolved)
    try {
      const mod = requireFromPlugin('wreq-js') as { fetch?: unknown }
      if (typeof mod?.fetch !== 'function') wreqError = 'wreq-js 已加载但没有导出 fetch'
    } catch (error) {
      wreqError = errorText(error)
    }
  }

  let npm: string | null = null
  let npmError: string | null = null
  try {
    npm = execFileSync(npmBin(), ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: process.platform === 'win32',
    }).trim()
  } catch (error) {
    npmError = errorText(error)
  }

  return {
    dir: ROOT,
    nodeModules: fs.existsSync(path.join(ROOT, 'node_modules')),
    wreqResolved,
    wreqVersion,
    wreqError,
    npm,
    npmError,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
  }
}

export function installReport(): InstallReport {
  return { ...install }
}

/** Starts an install if one is not already running; returns immediately. */
export function startInstall(): InstallReport {
  if (install.running) return installReport()
  install.running = true
  install.done = false
  install.ok = false
  install.output = ''
  install.registry = null
  void runInstall()
  return installReport()
}

async function runInstall(): Promise<void> {
  let output = ''
  for (const registry of REGISTRIES) {
    install.registry = registry
    output += `\n=== ${registry} ===\n`
    install.output = output.slice(-MAX_OUTPUT)
    const result = await runNpm(registry, REGISTRY_TIMEOUT_MS, (text) => {
      install.output = (output + text).slice(-MAX_OUTPUT)
    })
    output += result.output
    install.output = output.slice(-MAX_OUTPUT)
    if (result.ok) {
      install.running = false
      install.done = true
      install.ok = true
      install.registry = null
      return
    }
  }
  install.running = false
  install.done = true
  install.ok = false
  install.registry = null
}

function runNpm(
  registry: string,
  timeoutMs: number,
  onOutput: (text: string) => void,
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const args = [
      'install',
      '--omit=dev',
      '--no-audit',
      '--no-fund',
      '--no-save',
      '--no-package-lock',
      `--registry=${registry}`,
    ]
    let output = ''
    let settled = false
    let timer: NodeJS.Timeout | undefined

    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ ok, output })
    }

    const child = spawn(npmBin(), args, {
      cwd: ROOT,
      env: { ...process.env, npm_config_registry: registry },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
      windowsHide: true,
    })

    const capture = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-24_000)
      onOutput(output)
    }
    child.stdout?.on('data', capture)
    child.stderr?.on('data', capture)

    child.on('error', (error) => {
      output += `\n${errorText(error)}`
      onOutput(output)
      finish(false)
    })
    child.on('exit', (code) => {
      output += `\n(exit ${code ?? '-'})`
      finish(code === 0)
    })

    timer = setTimeout(() => {
      output += `\n超时：${Math.round(timeoutMs / 1000)} 秒内没有装完`
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      finish(false)
    }, timeoutMs)
    timer.unref?.()
  })
}
