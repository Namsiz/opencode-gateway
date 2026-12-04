/**
 * Upstream SSE -> gateway events.
 *
 * The upstream stream is OpenAI Chat Completions shaped, but the gateway must
 * still restore caller tool names, discard calls to the protocol anchor, and
 * normalize usage counters. One translator feeds both the streaming writer and
 * the non-streaming aggregator so the two paths cannot drift.
 */

import { openResponseBody } from '../upstream/response-body.js'
import { GatewayError } from './errors.js'
import type { Usage } from './types.js'
import { isRecord } from './types.js'

export type RelayEvent =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; index: number; id?: string; name?: string; arguments?: string }
  | { kind: 'finish'; reason: string }
  | { kind: 'usage'; usage: Usage }

export interface RelayOptions {
  body: ReadableStream<Uint8Array>
  signal: AbortSignal
  callerNameFor: (wire: string) => string
  dropAnchorCalls: boolean
  onMalformed?: (payload: string) => void
}

/** Yield complete SSE `data:` payloads, tolerant of CRLF and unframed relays. */
export async function* ssePayloads(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<string> {
  const reader = openResponseBody(body, signal)
  const decoder = new TextDecoder()
  let buffer = ''
  let data: string[] = []
  const flush = (): string | undefined => {
    if (!data.length) return undefined
    const payload = data.join('\n')
    data = []
    return payload.trim() ? payload : undefined
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) break
        let line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (!line) {
          const payload = flush()
          if (payload !== undefined) yield payload
          continue
        }
        if (line.startsWith(':')) continue
        if (line.startsWith('data')) {
          const rest = line.slice(4)
          if (!rest.startsWith(':')) continue
          const value = rest.slice(1)
          data.push(value.startsWith(' ') ? value.slice(1) : value)
        }
      }
    }
    buffer += decoder.decode()
    const tail = buffer.trim()
    if (tail.startsWith('data:')) data.push(tail.slice(5).replace(/^ /, ''))
    const payload = flush()
    if (payload !== undefined) yield payload
  } finally {
    reader.release()
  }
}

/** Some relays emit one JSON object per `data:` line with no blank separator. */
function parsePayloads(payload: string): unknown[] {
  try {
    return [JSON.parse(payload)]
  } catch {
    const parts: unknown[] = []
    for (const line of payload.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try { parts.push(JSON.parse(trimmed)) } catch { /* ignore */ }
    }
    return parts
  }
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Normalize the several usage spellings the relay has shipped. */
export function normalizeUsage(raw: unknown): Usage | undefined {
  if (!isRecord(raw)) return undefined
  const prompt = count(raw.prompt_tokens)
  const completion = count(raw.completion_tokens)
  const cached = count(isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details.cached_tokens : undefined)
    ?? count(raw.prompt_cache_hit_tokens)
    ?? count(raw.cached_tokens)
    ?? count(raw.cache_read_input_tokens)
  const reasoning = count(isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details.reasoning_tokens : undefined)
    ?? count(raw.reasoning_tokens)
  if (prompt === undefined && completion === undefined && cached === undefined && reasoning === undefined) return undefined
  const promptTokens = prompt ?? 0
  const completionTokens = completion ?? 0
  const total = count(raw.total_tokens) ?? promptTokens + completionTokens
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: total,
    ...(cached !== undefined ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(reasoning !== undefined ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  }
}

function finishReason(value: string): string {
  switch (value) {
    case 'stop':
    case 'length':
    case 'tool_calls':
    case 'content_filter':
      return value
    case 'function_call':
      return 'tool_calls'
    default:
      return 'stop'
  }
}

export async function* relayEvents(options: RelayOptions): AsyncGenerator<RelayEvent> {
  const dropped = new Set<number>()
  const named = new Set<number>()
  let fallbackIndex = 0
  let finish: string | undefined

  for await (const payload of ssePayloads(options.body, options.signal)) {
    if (payload.trim() === '[DONE]') break
    for (const parsed of parsePayloads(payload)) {
      if (!isRecord(parsed)) continue
      if (isRecord(parsed.error)) {
        const message = typeof parsed.error.message === 'string' ? parsed.error.message : 'The upstream relay reported an error.'
        throw new GatewayError(message, { status: 502, type: 'upstream_error', code: 'upstream_stream_error' })
      }
      const choices = Array.isArray(parsed.choices) ? parsed.choices : []
      const choice = isRecord(choices[0]) ? choices[0] : undefined
      const delta = choice && isRecord(choice.delta) ? choice.delta : undefined

      if (delta) {
        if (typeof delta.content === 'string' && delta.content) {
          yield { kind: 'text', text: delta.content }
        }
        const reasoning = typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string' ? delta.reasoning : undefined
        if (reasoning) yield { kind: 'reasoning', text: reasoning }

        if (Array.isArray(delta.tool_calls)) {
          for (const entry of delta.tool_calls) {
            if (!isRecord(entry)) continue
            const index = typeof entry.index === 'number' ? entry.index : fallbackIndex++
            if (dropped.has(index)) continue
            const fn = isRecord(entry.function) ? entry.function : undefined
            const wireName = fn && typeof fn.name === 'string' && fn.name ? fn.name : undefined
            if (wireName && options.dropAnchorCalls && wireName === 'read') {
              dropped.add(index)
              continue
            }
            const event: Extract<RelayEvent, { kind: 'tool' }> = { kind: 'tool', index }
            const id = typeof entry.id === 'string' && entry.id ? entry.id : undefined
            if (id !== undefined) event.id = id
            if (wireName !== undefined) {
              event.name = options.callerNameFor(wireName)
              named.add(index)
            }
            if (fn && typeof fn.arguments === 'string') event.arguments = fn.arguments
            yield event
          }
        }
        if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
          finish = finishReason(choice.finish_reason)
        }
      }

      const usage = normalizeUsage(parsed.usage ?? choice?.usage)
      if (usage) yield { kind: 'usage', usage }
    }
  }

  const reason = finish ?? 'stop'
  // If the only proposed calls were anchor calls, the turn ended with text.
  const effective = reason === 'tool_calls' && named.size === 0 ? 'stop' : reason
  yield { kind: 'finish', reason: effective }
}
