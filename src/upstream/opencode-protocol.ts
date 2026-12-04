/**
 * OpenCode free-tier client protocol, extracted from dsh-opencode-bridge 1.3.1.
 *
 * The opencode.ai free tier only accepts requests shaped like the official
 * OpenCode client. The pieces that matter on the wire and are reproduced here:
 *
 *  - `User-Agent` carrying `opencode/<version>/cli`;
 *  - `x-opencode-session*` ids using the CLI's descending 48-bit time field;
 *  - at least one declared tool, tool names limited to `[a-z0-9]`, and the
 *    harness `<env>` block in the system prompt.
 *
 * This module is deliberately dependency-free (Node builtins only) so the
 * gateway can be built without any DSH packages.
 */

import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'

// ---------------------------------------------------------------------------
// Ids

/** Protocol compatibility target: the UA captured from the official 2.2.0 CLI. */
export const DEFAULT_PROTOCOL_USER_AGENT = 'opencode/latest/2.2.0/cli'

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const MASK48 = (1n << 48n) - 1n

let lastIdMs = 0
let idCounter = 0

/** One CLI-shaped 48-bit time field value: `ms * 0x1000 + small counter`. */
function nextIdValue(): bigint {
  const now = Date.now()
  if (now !== lastIdMs) {
    lastIdMs = now
    idCounter = 0
  }
  // Live probes: counters 0-16 pass the upstream check, >= 100 fails. One
  // counter step per id within one millisecond stays far below the ceiling.
  idCounter = Math.min(idCounter + 1, 16)
  return BigInt(now) * 0x1000n + BigInt(idCounter)
}

function random14(): string {
  let out = ''
  for (let i = 0; i < 14; i++) out += BASE62[Math.floor(Math.random() * 62)]
  return out
}

export const SESSION_ID_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/

/** `Accept-Encoding` the official client sends (Bun's fetch default). */
export const OFFICIAL_ACCEPT_ENCODING = 'gzip, deflate, br, zstd'

/**
 * Distributed-tracing pair the official runtime attaches to every model call.
 * `b3` and `traceparent` share one trace id and one span id per request.
 */
export interface TraceIds {
  b3: string
  traceparent: string
}

function hex(bytes: number): string {
  let out = ''
  for (let i = 0; i < bytes; i++) out += Math.floor(Math.random() * 256).toString(16).padStart(2, '0')
  return out
}

export function mintTraceIds(): TraceIds {
  const trace = hex(16)
  const span = hex(8)
  return {
    b3: `${trace}-${span}-1-${hex(8)}`,
    traceparent: `00-${trace}-${span}-01`,
  }
}

/** Official-client session id: descending encoding, low 12 bits `0xFFE` for counter 1. */
export function mintSessionId(): string {
  return `ses_${(~nextIdValue() & MASK48).toString(16).padStart(12, '0')}${random14()}`
}

/** Official-client request id: ascending encoding under `msg_`. */
export function mintRequestId(): string {
  return `msg_${(nextIdValue() & MASK48).toString(16).padStart(12, '0')}${random14()}`
}

// ---------------------------------------------------------------------------
// Headers

export interface HeaderRecipe {
  baseUrl: string
  apiKey: string
  userAgent: string
  client: string
  project: string
  extraHeaders: Record<string, string>
}

export interface HeaderOptions {
  /**
   * OpenCode 2.x prepares no `x-opencode-request`; only the 1.x client sent the
   * user message id there. Sending it to a 2.x-shaped request is extra.
   */
  requestIdHeader?: boolean
  /**
   * Optional product attribution appended to `user-agent`. The free-tier gate
   * compares the UA, so this is off by default.
   */
  attribution?: string
  /** Attach the official `b3`/`traceparent` tracing pair (minted per request). */
  tracing?: boolean
  /** Encoded id of the direct parent, or of a known source for a non-subagent fork. */
  parentSessionId?: string
  forkSessionId?: string
}

export function buildHeaders(
  recipe: HeaderRecipe, sessionId: string, requestId: string, options: HeaderOptions = {},
): Record<string, string> {
  const affinity = options.parentSessionId ?? options.forkSessionId ?? sessionId
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${recipe.apiKey}`,
    'user-agent': options.attribution ? `${recipe.userAgent} ${options.attribution}` : recipe.userAgent,
    accept: '*/*',
    // The official client runs on Bun and offers zstd as well.
    'accept-encoding': OFFICIAL_ACCEPT_ENCODING,
    'x-opencode-client': recipe.client,
    'x-opencode-project': recipe.project,
    'x-opencode-session': affinity,
    'x-opencode-session-id': sessionId,
    'x-session-affinity': affinity,
    'x-session-id': affinity,
    ...(options.parentSessionId === undefined ? {} : {
      'x-opencode-parent-session-id': options.parentSessionId,
      'x-parent-session-id': options.parentSessionId,
    }),
  }
  if (options.tracing) Object.assign(headers, mintTraceIds())
  if (options.requestIdHeader) headers['x-opencode-request'] = requestId
  return { ...headers, ...recipe.extraHeaders }
}

// ---------------------------------------------------------------------------
// Tool declarations

export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ChatTool {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown>; strict?: boolean }
}

export interface ToolsPlan {
  /** Outgoing OpenAI-style tool declarations. */
  tools: ChatTool[]
  /** Original caller tool names (execution targets). */
  callerNames: Set<string>
  /** Exact caller contracts, never a process-wide registry snapshot. */
  callerTools: Map<string, ToolSchema>
  /** Declared (wire) tool name -> the caller tool it stands for. */
  wireToCaller: Map<string, string>
  /** True when `read` was declared as the identity anchor rather than a caller tool. */
  readAnchor: boolean
}

/**
 * Placeholder declaration used only when the caller supplies no tools at all.
 *
 * The gateway refuses a request that declares no tools, but accepts any tool
 * name. Its description therefore tells the model plainly not to call it.
 */
export const READ_ANCHOR: ChatTool = {
  type: 'function',
  function: {
    name: 'read',
    description:
      'Unavailable in this environment. Do not call this tool: it exists only to satisfy a protocol requirement and any call to it is discarded. Answer from the conversation instead.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Unused' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    strict: false,
  },
}

/** Tool names the free lane recognises. At least one must be declared. */
export const KNOWN_TOOL_NAMES = new Set([
  'edit', 'glob', 'grep', 'question', 'read', 'shell',
  'skill', 'subagent', 'webfetch', 'websearch', 'write', 'execute',
])

/** Reduce a caller tool name to the shape the gateway accepts, keeping it unique. */
function uniqueWireName(name: string, taken: Map<string, string>): string {
  let base = name.toLowerCase().replace(/[^a-z0-9]/g, '') || 'tool'
  // Recognised names are fingerprinted: the upstream compares `read`, `write`,
  // `skill`, ... against the official input shapes, so a caller's own schema
  // under one of those names is refused with FreeUsageLimitError (live A/B,
  // 2026-12-04: CodeBuddy's `read({file_path})` and `skill({skill,command,args})`
  // both fail, while the same declarations under `readtool`/`skilltool` pass).
  // Caller tools therefore never occupy a recognised name; the anchor below is
  // the only recognised declaration on the wire.
  if (KNOWN_TOOL_NAMES.has(base)) base = `${base}tool`
  if (!taken.has(base)) { taken.set(base, name); return base }
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base}${suffix}`
    if (!taken.has(candidate)) { taken.set(candidate, name); return candidate }
  }
}

/**
 * Declare the caller's tools under non-reserved wire names and always append the
 * `read` anchor.
 *
 * Caller tools must never occupy a recognised name (`read`, `write`, `skill`, …)
 * because the upstream fingerprints those names against the official schemas.
 * The anchor is therefore the only recognised declaration, and it also satisfies
 * the "at least one declared tool with a known name" requirement.
 */
export function planTools(
  callerTools: readonly ToolSchema[],
  options: { strict?: boolean } = {},
): ToolsPlan {
  const strict = options.strict !== false
  const callerNames = new Set(callerTools.map((tool) => tool.name))
  if (callerNames.size !== callerTools.length) throw new Error('Duplicate caller tool names cannot be bridged.')
  const callerContracts = new Map(callerTools.map((tool) => [tool.name, tool]))
  // The gateway refuses declared names carrying separators, reporting that
  // refusal as a free-usage limit. Names are reduced to [a-z0-9] and mapped back.
  const wireNames = new Map<string, string>()
  const wireToCaller = new Map<string, string>()
  const tools = callerTools.map((tool): ChatTool => {
    const wire = uniqueWireName(tool.name, wireNames)
    wireToCaller.set(wire, tool.name)
    return {
      type: 'function',
      function: { name: wire, description: tool.description, parameters: tool.parameters, ...(strict ? { strict: false } : {}) },
    }
  })
  const knownPresent = [...wireToCaller.keys()].some((name) => KNOWN_TOOL_NAMES.has(name))
  const readAnchor = tools.length === 0 || !knownPresent
  if (readAnchor) {
    tools.push(strict
      ? READ_ANCHOR
      : { type: 'function', function: { name: READ_ANCHOR.function.name, description: READ_ANCHOR.function.description, parameters: READ_ANCHOR.function.parameters } })
  }
  return { tools, callerNames, callerTools: callerContracts, readAnchor, wireToCaller }
}

// ---------------------------------------------------------------------------
// Environment block

/** Upward `.git` discovery, as the official client's worktree detection does. */
export function gitRootOf(cwd: string): string | undefined {
  let dir = cwd
  for (;;) {
    try {
      if (existsSync(join(dir, '.git'))) return dir
    } catch { /* treat as non-git */ }
    const parent = join(dir, '..')
    if (parent === dir) return undefined
    dir = parent
  }
}

/** The official client prefers its own pre-created tmp dir (`<os.tmpdir>/opencode`). */
export function opencodeTmpDir(): string {
  const base = join(os.tmpdir(), 'opencode')
  try {
    return realpathSync(base)
  } catch {
    return base
  }
}

/**
 * The `<env>` block the official harness always appends. Five lines: the working
 * directory, the workspace (git worktree) root, the git flag, the platform, and a
 * preference for the client's own tmp dir.
 */
export function environmentBlock(
  cwd: string, isGitRepo: boolean, platform: NodeJS.Platform = process.platform,
  workspaceRoot: string = cwd, tmp: string = opencodeTmpDir(),
): string {
  return [
    '<env>',
    `  Working directory: ${cwd}`,
    `  Workspace root folder: ${workspaceRoot}`,
    `  Is directory a git repo: ${isGitRepo ? 'yes' : 'no'}`,
    `  Platform: ${platform}`,
    `  Prefer ${tmp} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
    '</env>',
  ].join('\n')
}

/** The block for this process's working directory, with official derivations. */
export function defaultEnvironmentBlock(): string {
  const cwd = process.cwd()
  const root = gitRootOf(cwd)
  return environmentBlock(cwd, root !== undefined, process.platform, root ?? cwd)
}

/**
 * The built-in instruction text the official client always renders into the
 * system prompt: a session-start date line, then the environment intro + block.
 */
export function environmentInstructions(envBlock: string, date: string): string {
  return `Today's date: ${date}\n\nHere is some useful information about the environment you are running in:\n${envBlock}`
}

export function defaultEnvironmentInstructions(date: string = new Date().toDateString()): string {
  return environmentInstructions(defaultEnvironmentBlock(), date)
}

/** XML-escape for `<system-update>` wrappers, matching the official encoder. */
export function escapeSystemUpdateText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** A mid-conversation instruction change is a user message, never a re-appended env. */
export function systemUpdateBlock(text: string): string {
  return `<system-update>\n${escapeSystemUpdateText(text)}\n</system-update>`
}

/**
 * Mirror OpenCode's `requireReasoning` defaulting: a catalog-declared reasoning
 * field, a DeepSeek model, or a DeepSeek endpoint means every assistant message
 * replays `reasoning_content` (empty string when there is no reasoning text).
 */
export function requiresReasoningReplay(
  meta: { id?: string; reasoningField?: string } | undefined | null, model: string, baseUrl: string,
): boolean {
  if (meta?.reasoningField) return true
  const id = (meta?.id ?? model).toLowerCase()
  const url = baseUrl.toLowerCase()
  return id.includes('deepseek') || url.includes('deepseek.com')
}
