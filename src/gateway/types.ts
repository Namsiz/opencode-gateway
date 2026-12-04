/** Loose OpenAI Chat Completions shapes used by the gateway. */

export type JsonRecord = Record<string, unknown>

export function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export interface ImageUrlPart {
  type: 'image_url'
  image_url: { url: string; detail?: string }
}

export interface TextPart {
  type: 'text'
  text: string
}

export type ContentPart = TextPart | ImageUrlPart | { type: string; [key: string]: unknown }

export type MessageContent = string | ContentPart[] | null

export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface OpenAIMessage {
  role: string
  content?: MessageContent
  name?: string
  tool_call_id?: string
  tool_calls?: ToolCall[]
  reasoning_content?: string
  /** Some clients (Cherry Studio, OpenRouter-style) spell reasoning this way. */
  reasoning?: string
  [key: string]: unknown
}

export interface ChatCompletionRequest extends JsonRecord {
  model?: unknown
  messages?: unknown
  tools?: unknown
  tool_choice?: unknown
  stream?: unknown
  stream_options?: unknown
  max_tokens?: unknown
  max_completion_tokens?: unknown
  temperature?: unknown
  top_p?: unknown
  stop?: unknown
  response_format?: unknown
  reasoning_effort?: unknown
  n?: unknown
}

/** OpenAI-shaped usage, derived from the upstream counters. */
export interface Usage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  prompt_tokens_details?: { cached_tokens?: number }
  completion_tokens_details?: { reasoning_tokens?: number }
}

/** One assistant tool call, already restored to the caller's tool name. */
export interface AssembledToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}
