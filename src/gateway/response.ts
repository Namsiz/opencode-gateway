/** Aggregation and OpenAI-shaped response bodies. */

import { randomUUID } from 'node:crypto'
import type { RelayEvent } from './relay.js'
import type { AssembledToolCall, Usage } from './types.js'

export interface Assembled {
  content: string
  reasoning: string
  toolCalls: AssembledToolCall[]
  finish: string
  usage?: Usage
}

interface CallDraft {
  id?: string
  name?: string
  arguments: string
}

export async function collectEvents(events: AsyncIterable<RelayEvent>): Promise<Assembled> {
  let content = ''
  let reasoning = ''
  let finish = 'stop'
  let usage: Usage | undefined
  const drafts = new Map<number, CallDraft>()

  for await (const event of events) {
    switch (event.kind) {
      case 'text':
        content += event.text
        break
      case 'reasoning':
        reasoning += event.text
        break
      case 'tool': {
        const draft = drafts.get(event.index) ?? { arguments: '' }
        if (event.id !== undefined) draft.id = event.id
        if (event.name !== undefined) draft.name = event.name
        if (event.arguments !== undefined) draft.arguments += event.arguments
        drafts.set(event.index, draft)
        break
      }
      case 'finish':
        finish = event.reason
        break
      case 'usage':
        usage = event.usage
        break
    }
  }

  const toolCalls: AssembledToolCall[] = [...drafts.entries()]
    .sort(([left], [right]) => left - right)
    .flatMap(([index, draft]) => draft.name === undefined ? [] : [{
      id: draft.id && draft.id.length ? draft.id : `call_${index}_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      type: 'function' as const,
      function: { name: draft.name, arguments: draft.arguments || '{}' },
    }])

  return {
    content,
    reasoning,
    toolCalls,
    finish: toolCalls.length && finish === 'stop' ? 'tool_calls' : finish,
    ...(usage ? { usage } : {}),
  }
}

export function completionId(): string {
  return `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 26)}`
}

export interface StreamMeta {
  id: string
  created: number
  model: string
}

/** One `chat.completion.chunk` payload. */
export function chunkPayload(
  meta: StreamMeta,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
  usage?: Usage,
): Record<string, unknown> {
  return {
    id: meta.id,
    object: 'chat.completion.chunk',
    created: meta.created,
    model: meta.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }
}

/** Usage-only trailer chunk, as OpenAI sends with `stream_options.include_usage`. */
export function usageChunkPayload(meta: StreamMeta, usage: Usage): Record<string, unknown> {
  return {
    id: meta.id,
    object: 'chat.completion.chunk',
    created: meta.created,
    model: meta.model,
    choices: [],
    usage,
  }
}

export function completionPayload(meta: StreamMeta, assembled: Assembled): Record<string, unknown> {
  const hasTools = assembled.toolCalls.length > 0
  return {
    id: meta.id,
    object: 'chat.completion',
    created: meta.created,
    model: meta.model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: assembled.content.length ? assembled.content : (hasTools ? null : ''),
        ...(assembled.reasoning.length ? { reasoning_content: assembled.reasoning } : {}),
        ...(hasTools ? { tool_calls: assembled.toolCalls } : {}),
      },
      logprobs: null,
      finish_reason: assembled.finish,
    }],
    usage: assembled.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}
