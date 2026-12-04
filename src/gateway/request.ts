/**
 * OpenAI Chat Completions -> OpenCode free-tier wire request.
 *
 * Everything the upstream gate inspects is produced here: a single folded
 * system message ending in the harness `<env>` block, sanitized tool names with
 * at least one recognised declaration, the official body key order, and the
 * catalog-derived output limit.
 */

import type { GatewayConfig, ToolMode } from '../config.js'
import type { FreeModel } from '../upstream/catalog.js'
import {
  planTools,
  requiresReasoningReplay,
  type ChatTool,
  type ToolSchema,
  type ToolsPlan,
} from '../upstream/opencode-protocol.js'
import { badRequest } from './errors.js'
import type { SessionState } from './session.js'
import { isRecord, type ChatCompletionRequest, type ContentPart, type OpenAIMessage } from './types.js'

export interface TranslateInput {
  raw: ChatCompletionRequest
  config: GatewayConfig
  session: SessionState
  meta?: FreeModel
}

export interface WirePlan {
  model: string
  endpoint: string
  body: Record<string, unknown>
  plan: ToolsPlan
  /** Wire tool name -> the caller's original name. */
  callerNameFor: (wire: string) => string
  /** True when the only declared `read` is the protocol anchor; such calls are discarded. */
  dropAnchorCalls: boolean
  stream: boolean
  includeUsage: boolean
  supportsImages: boolean
  toolCount: number
  leanTools: boolean
}

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/
const LEAN_DESCRIPTION_CHARS = 160
const LEAN_TRIGGER_TOOLS = 16
const LEAN_TRIGGER_BYTES = 6_000

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

/** Plain-text projection of a message's content, used for system folding and tool results. */
export function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') { parts.push(part); continue }
    if (!isRecord(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    else if (part.type === 'image_url') parts.push('[image]')
    else if (part.type === 'input_image') parts.push('[image]')
    else if (part.type === 'file') parts.push('[file]')
  }
  return parts.join('\n')
}

/** The first user turn, used to derive a stable conversation key. */
export function firstUserText(messages: readonly OpenAIMessage[]): string {
  for (const message of messages) {
    if (message.role === 'user') return contentToText(message.content)
  }
  return ''
}

function callerTools(raw: ChatCompletionRequest): ToolSchema[] {
  const declared = Array.isArray(raw.tools)
    ? raw.tools
    : Array.isArray(raw.functions)
      ? (raw.functions as unknown[]).map(fn => ({ type: 'function', function: fn }))
      : []
  const tools: ToolSchema[] = []
  const names = new Set<string>()
  for (const entry of declared) {
    if (!isRecord(entry)) continue
    const fn = entry.function ?? entry
    if (!isRecord(fn)) continue
    const name = stringValue(fn.name)
    if (!name) continue
    if (names.has(name)) throw badRequest(`Duplicate tool name "${name}".`, 'duplicate_tool', 'tools')
    names.add(name)
    const description = typeof fn.description === 'string' ? fn.description : ''
    const parameters = isRecord(fn.parameters) ? fn.parameters : { type: 'object', properties: {} }
    tools.push({ name, description, parameters })
  }
  return tools
}

/** Drop every nested `description` so a large tool block stays neutral in shape. */
function compactSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactSchema)
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, nested] of Object.entries(value)) {
    if (key === 'description' || key === '$schema' || key === 'examples') continue
    out[key] = compactSchema(nested)
  }
  return out
}

function applyToolMode(tools: readonly ToolSchema[], mode: ToolMode): { tools: ToolSchema[]; lean: boolean } {
  if (mode === 'full' || tools.length === 0) return { tools: [...tools], lean: false }
  const lean = mode === 'lean'
    || tools.length > LEAN_TRIGGER_TOOLS
    || JSON.stringify(tools).length > LEAN_TRIGGER_BYTES
  if (!lean) return { tools: [...tools], lean: false }
  return {
    lean: true,
    tools: tools.map(tool => ({
      name: tool.name,
      description: tool.description.slice(0, LEAN_DESCRIPTION_CHARS),
      parameters: compactSchema(tool.parameters) as Record<string, unknown>,
    })),
  }
}

function sanitizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '') || 'tool'
}

function numeric(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : undefined
}

function stopValue(value: unknown): string[] | undefined {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : undefined
  if (!list) return undefined
  const stops = list.filter((item): item is string => typeof item === 'string' && item.length > 0).slice(0, 4)
  return stops.length ? stops : undefined
}

interface ImageBudget {
  remaining: number
}

function userContent(
  content: unknown,
  supportsImages: boolean,
  budget: ImageBudget,
): string | ContentPart[] {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const textParts: string[] = []
  const parts: ContentPart[] = []
  let images = 0
  for (const part of content) {
    if (typeof part === 'string') {
      textParts.push(part)
      parts.push({ type: 'text', text: part })
      continue
    }
    if (!isRecord(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') {
      textParts.push(part.text)
      parts.push({ type: 'text', text: part.text })
      continue
    }
    if ((part.type === 'image_url' || part.type === 'input_image') && isRecord(part.image_url) && typeof part.image_url.url === 'string') {
      const url = part.image_url.url
      const size = url.length
      if (!supportsImages || size > budget.remaining) {
        const reason = supportsImages ? 'size budget exhausted' : 'model is text-only'
        const note = `[image omitted: ${reason}]`
        textParts.push(note)
        parts.push({ type: 'text', text: note })
        continue
      }
      budget.remaining -= size
      images++
      parts.push({ type: 'image_url', image_url: { url } })
      continue
    }
    if (part.type === 'file') {
      textParts.push('[file omitted]')
      parts.push({ type: 'text', text: '[file omitted]' })
    }
  }
  if (images === 0) return textParts.join('\n')
  return parts
}

function assistantContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') texts.push(part)
    else if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') texts.push(part.text)
  }
  // Official OpenAI Chat lowering joins assistant text blocks with "".
  return texts.join('')
}

function messageReasoning(message: OpenAIMessage): string | undefined {
  if (typeof message.reasoning_content === 'string') return message.reasoning_content
  if (typeof message.reasoning === 'string') return message.reasoning
  return undefined
}

function messageId(index: number): string {
  return `call_${Date.now().toString(36)}_${index}`
}

export function translateRequest(input: TranslateInput): WirePlan {
  const { raw, config, session, meta } = input
  const model = stringValue(raw.model)
  if (!model) throw badRequest('"model" is required.', 'missing_model', 'model')
  if (!MODEL_RE.test(model)) throw badRequest(`Unsupported model id "${model}".`, 'invalid_model', 'model')

  if (typeof raw.n === 'number' && raw.n !== 1) {
    throw badRequest('Only n=1 is supported by this gateway.', 'unsupported_parameter', 'n')
  }
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
    throw badRequest('"messages" must be a non-empty array.', 'invalid_messages', 'messages')
  }

  const incoming: OpenAIMessage[] = []
  for (const entry of raw.messages) {
    if (!isRecord(entry) || typeof entry.role !== 'string') {
      throw badRequest('Every message needs a string "role".', 'invalid_messages', 'messages')
    }
    incoming.push(entry as OpenAIMessage)
  }

  const supportsImages = meta?.inputModalities?.includes('image') === true
  const budget: ImageBudget = { remaining: Math.max(0, config.maxImageBytes) }

  // Every caller system/developer message is folded into the single leading
  // system message; the official client never sends a second one.
  const systemParts: string[] = []
  const conversation: OpenAIMessage[] = []
  for (const message of incoming) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = contentToText(message.content)
      if (text.trim()) systemParts.push(text)
      continue
    }
    conversation.push(message)
  }
  systemParts.push(session.instructions)

  const applied = applyToolMode(callerTools(raw), config.toolMode)
  const plan = planTools(applied.tools, { strict: config.toolStrict })
  const callerToWire = new Map<string, string>()
  for (const [wire, caller] of plan.wireToCaller) callerToWire.set(caller, wire)
  const wireNameFor = (name: string): string => callerToWire.get(name) ?? sanitizeName(name)
  const callerNameFor = (wire: string): string => plan.wireToCaller.get(wire) ?? wire

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: systemParts.filter(part => part.trim().length > 0).join('\n') },
  ]

  for (const message of conversation) {
    switch (message.role) {
      case 'user': {
        const content = userContent(message.content, supportsImages, budget)
        if (typeof content === 'string') {
          if (!content.trim()) continue
        } else if (content.length === 0) continue
        messages.push({ role: 'user', content })
        break
      }
      case 'assistant': {
        const content = assistantContent(message.content)
        const calls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = []
        if (Array.isArray(message.tool_calls)) {
          let ordinal = 0
          for (const call of message.tool_calls) {
            if (!isRecord(call)) continue
            ordinal++
            const fn = isRecord(call.function) ? call.function : undefined
            const name = fn && typeof fn.name === 'string' ? fn.name : undefined
            if (!name) continue
            calls.push({
              id: typeof call.id === 'string' && call.id ? call.id : messageId(ordinal),
              type: 'function',
              function: {
                name: wireNameFor(name),
                arguments: typeof fn?.arguments === 'string' ? fn.arguments : JSON.stringify(fn?.arguments ?? {}),
              },
            })
          }
        }
        messages.push({
          role: 'assistant',
          content: content.length === 0 && calls.length > 0 ? null : content,
          ...(calls.length ? { tool_calls: calls } : {}),
          ...(messageReasoning(message) !== undefined ? { reasoning_content: messageReasoning(message) } : {}),
        })
        break
      }
      case 'tool':
      case 'function': {
        const text = contentToText(message.content)
        const id = typeof message.tool_call_id === 'string' && message.tool_call_id
          ? message.tool_call_id
          : `call_${typeof message.name === 'string' ? sanitizeName(message.name) : 'tool'}`
        messages.push({ role: 'tool', tool_call_id: id, content: text })
        break
      }
      default: {
        const text = contentToText(message.content)
        if (text.trim()) messages.push({ role: 'user', content: text })
        break
      }
    }
  }

  if (session.systemUpdate) messages.push({ role: 'user', content: session.systemUpdate })

  // Reasoning replay: the official encoder sends the field on every assistant
  // message when the route requires it, empty string included.
  const requireReasoning = requiresReasoningReplay(meta, model, config.baseUrl)
  if (requireReasoning) {
    for (const message of messages) {
      if (message.role === 'assistant' && typeof message.reasoning_content !== 'string') {
        message.reasoning_content = ''
      }
    }
  }

  const requestedLimit = numeric(raw.max_completion_tokens, 1, 1_000_000)
    ?? numeric(raw.max_tokens, 1, 1_000_000)
  const minimum = Math.max(0, config.minOutputTokens)
  let outputLimit = requestedLimit !== undefined ? Math.max(requestedLimit, minimum) : (minimum || 32_000)
  if (meta?.maxOutputTokens && meta.maxOutputTokens > 0) {
    outputLimit = Math.min(outputLimit, meta.maxOutputTokens)
  }

  const body: Record<string, unknown> = {
    model,
    messages,
    tools: plan.tools as ChatTool[],
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: outputLimit,
  }
  const temperature = numeric(raw.temperature, 0, 2)
  if (temperature !== undefined) body.temperature = temperature
  const topP = numeric(raw.top_p, 0, 1)
  if (topP !== undefined) body.top_p = topP
  const stop = stopValue(raw.stop)
  if (stop) body.stop = stop
  if (isRecord(raw.response_format) && typeof raw.response_format.type === 'string') {
    body.response_format = raw.response_format
  }
  if (typeof raw.tool_choice === 'string' && (raw.tool_choice === 'none' || raw.tool_choice === 'required')) {
    body.tool_choice = raw.tool_choice
  } else if (isRecord(raw.tool_choice) && raw.tool_choice.type === 'function' && isRecord(raw.tool_choice.function)) {
    const name = stringValue(raw.tool_choice.function.name)
    if (name) body.tool_choice = { type: 'function', function: { name: wireNameFor(name) } }
  }
  if (typeof raw.reasoning_effort === 'string') {
    const metaEfforts = meta?.efforts?.map(effort => effort.id)
    if (!metaEfforts || metaEfforts.includes(raw.reasoning_effort)) body.reasoning_effort = raw.reasoning_effort
  }

  const base = (meta?.api ?? config.baseUrl).replace(/\/+$/, '')
  const stream = raw.stream === true
  const includeUsage = isRecord(raw.stream_options) && raw.stream_options.include_usage === true

  return {
    model,
    endpoint: `${base}/chat/completions`,
    body,
    plan,
    callerNameFor,
    dropAnchorCalls: plan.readAnchor && !plan.wireToCaller.has('read'),
    stream,
    includeUsage,
    supportsImages,
    toolCount: plan.tools.length,
    leanTools: applied.lean,
  }
}
