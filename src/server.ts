/**
 * Local HTTP surface: OpenAI-compatible `/v1/models` and `/v1/chat/completions`
 * on top of the OpenCode free-tier wire protocol.
 */

import http from 'node:http'
import { appendFileSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import type { GatewayConfig } from './config.js'
import { errorBody, GatewayError, badRequest, unauthorized } from './gateway/errors.js'
import { firstUserText, translateRequest } from './gateway/request.js'
import { relayEvents } from './gateway/relay.js'
import {
  chunkPayload,
  collectEvents,
  completionId,
  completionPayload,
  usageChunkPayload,
  type StreamMeta,
} from './gateway/response.js'
import { conversationKey, SessionRegistry } from './gateway/session.js'
import { isRecord, type ChatCompletionRequest, type OpenAIMessage, type Usage } from './gateway/types.js'
import type { FreeModel, FreeModelCatalog } from './upstream/catalog.js'
import type { LoggerLike } from './upstream/logger.js'
import {
  buildHeaders,
  mintRequestId,
  type HeaderRecipe,
} from './upstream/opencode-protocol.js'
import { EgressCoolingError, fetchWithPool, type ProxyPool } from './upstream/proxy-pool.js'

export const GATEWAY_VERSION = '0.1.0'

export interface GatewayDeps {
  config: GatewayConfig
  catalog: FreeModelCatalog
  pool: ProxyPool
  logger: LoggerLike
  recipe: HeaderRecipe
  sessions: SessionRegistry
  bunFetch?: typeof fetch
}

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, x-api-key, x-session-id, x-conversation-id',
  'access-control-max-age': '86400',
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown, extra: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extra,
  })
  res.end(body)
}

function sendError(res: http.ServerResponse, error: GatewayError, extra: Record<string, string> = {}): void {
  sendJson(res, error.status, errorBody(error), extra)
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function authorize(req: http.IncomingMessage, config: GatewayConfig): void {
  if (!config.apiKey) return
  const authorization = req.headers.authorization
  const bearer = typeof authorization === 'string' && authorization.startsWith('Bearer ')
    ? authorization.slice(7).trim()
    : undefined
  const apiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined
  const provided = bearer ?? apiKey
  if (!provided || !safeEqual(provided, config.apiKey)) throw unauthorized()
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  let overflow = false
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > limit) { overflow = true; continue }
    chunks.push(buffer)
  }
  if (overflow) throw new GatewayError('Request body is too large.', { status: 413, type: 'invalid_request_error', code: 'body_too_large' })
  return Buffer.concat(chunks).toString('utf8')
}

function headerSessionId(req: http.IncomingMessage): string | undefined {
  for (const name of ['x-session-id', 'x-conversation-id', 'x-opencode-session']) {
    const value = req.headers[name]
    if (typeof value === 'string' && value.trim()) return value
  }
  return undefined
}

function modelListing(models: readonly FreeModel[]): Record<string, unknown> {
  return {
    object: 'list',
    data: models.map(model => ({
      id: model.id,
      object: 'model',
      created: 0,
      owned_by: 'opencode',
      name: model.name,
      ...(model.contextWindow ? { context_window: model.contextWindow, context_length: model.contextWindow } : {}),
      ...(model.maxOutputTokens ? { max_output_tokens: model.maxOutputTokens } : {}),
      ...(model.inputModalities?.length ? { input_modalities: [...model.inputModalities] } : {}),
    })),
  }
}

async function modelMap(catalog: FreeModelCatalog, signal: AbortSignal): Promise<Map<string, FreeModel>> {
  const models = await catalog.list(signal)
  return new Map(models.map(model => [model.id, model]))
}

interface UpstreamFailure {
  status: number
  message: string
  code: string | undefined
  retryAfterMs?: number
}

function retryAfterSeconds(value: string | string[] | undefined): number | undefined {
  if (typeof value !== 'string') return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(86_400, Math.ceil(seconds))
  const date = Date.parse(value)
  if (Number.isFinite(date)) return Math.max(1, Math.min(86_400, Math.ceil((date - Date.now()) / 1000)))
  return undefined
}

async function upstreamFailure(response: Response): Promise<UpstreamFailure> {
  const text = await response.text().catch(() => '')
  let message = text.trim()
  let code: string | undefined
  let type: string | undefined
  try {
    const parsed: unknown = JSON.parse(text)
    if (isRecord(parsed) && isRecord(parsed.error)) {
      if (typeof parsed.error.message === 'string') message = parsed.error.message
      if (typeof parsed.error.code === 'string') code = parsed.error.code
      if (typeof parsed.error.type === 'string') type = parsed.error.type
    }
  } catch { /* keep raw text */ }
  if (!message) message = `Upstream returned HTTP ${response.status}.`
  const retryAfter = retryAfterSeconds(response.headers.get('retry-after') ?? undefined)
  return {
    status: response.status === 429 ? 429 : response.status >= 500 ? 502 : response.status,
    message: type ? `${message} (${type})` : message,
    code: code ?? (response.status === 429 ? 'rate_limit_exceeded' : 'upstream_error'),
    ...(retryAfter !== undefined ? { retryAfterMs: retryAfter * 1000 } : {}),
  }
}

function abortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

function failureResponse(error: unknown, config: GatewayConfig, clientAborted: boolean): GatewayError {
  if (clientAborted) return new GatewayError('Client disconnected.', { status: 499, type: 'client_error', code: 'client_closed_request' })
  if (error instanceof EgressCoolingError) {
    return new GatewayError(error.message, { status: 503, type: 'upstream_unavailable', code: 'egress_cooling' })
  }
  if (abortError(error)) {
    return new GatewayError(`Upstream request timed out after ${Math.round(config.timeoutMs / 1000)}s.`, {
      status: 504, type: 'timeout_error', code: 'upstream_timeout',
    })
  }
  const message = error instanceof Error ? error.message : 'Upstream request failed.'
  return new GatewayError(message, { status: 502, type: 'upstream_error', code: 'upstream_unreachable' })
}

async function handleChat(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: GatewayDeps,
): Promise<void> {
  const started = Date.now()
  const { config, logger } = deps
  const text = await readBody(req, config.maxRequestBytes)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw badRequest('Request body is not valid JSON.', 'invalid_json')
  }
  if (!isRecord(parsed)) throw badRequest('Request body must be a JSON object.', 'invalid_body')
  const raw = parsed as ChatCompletionRequest
  const model = typeof raw.model === 'string' ? raw.model : ''
  const callerMessages = Array.isArray(raw.messages) ? raw.messages as OpenAIMessage[] : []
  const key = conversationKey({ headerSessionId: headerSessionId(req), model, firstUserText: firstUserText(callerMessages) })
  const session = deps.sessions.resolve(key)

  const controller = new AbortController()
  const timeout = AbortSignal.timeout(config.timeoutMs)
  const signal = AbortSignal.any([controller.signal, timeout])
  let clientAborted = false
  res.on('close', () => {
    if (!res.writableEnded) {
      clientAborted = true
      controller.abort(new DOMException('Client disconnected', 'AbortError'))
    }
  })

  let meta: FreeModel | undefined
  try {
    meta = (await modelMap(deps.catalog, signal)).get(model)
  } catch {
    // Discovery failure must not block a request: the model id is forwarded as-is.
    meta = undefined
  }

  const plan = translateRequest({ raw, config, session, meta })
  const requestId = mintRequestId()
  const headers = buildHeaders(deps.recipe, session.id, requestId, {
    requestIdHeader: config.requestIdHeader,
    tracing: config.tracing,
  })
  const serialized = JSON.stringify(plan.body)
  if (config.dumpRequestsTo) {
    try {
      appendFileSync(config.dumpRequestsTo, `${JSON.stringify({
        at: new Date().toISOString(),
        request: requestId,
        model: plan.model,
        headers,
        body: plan.body,
      })}\n`)
    } catch { /* a diagnostic write must never break the request */ }
  }

  logger.info('gateway', 'chat request', {
    model: plan.model,
    messages: callerMessages.length,
    tools: plan.toolCount,
    toolNames: [...plan.plan.wireToCaller.keys()].join(','),
    toolsBytes: JSON.stringify(plan.plan.tools).length,
    bodyBytes: Buffer.byteLength(serialized),
    leanTools: plan.leanTools,
    stream: plan.stream,
    session: session.id,
    request: requestId,
  })

  let response: Response
  try {
    response = await fetchWithPool({
      pool: deps.pool,
      url: plan.endpoint,
      init: { method: 'POST', headers, body: serialized, signal },
      signal,
      ...(deps.bunFetch ? { fetchImpl: deps.bunFetch } : {}),
      throttledStatuses: [429],
      // A free-usage rejection is request-scoped: rotating egress would not lift it.
      throttleScope: async () => 'request',
    })
  } catch (error) {
    const failure = failureResponse(error, config, clientAborted)
    logger.warn('gateway', 'chat transport failed', { model: plan.model, request: requestId, error: failure.message })
    if (!clientAborted) sendError(res, failure)
    return
  }

  if (!response.ok) {
    const failure = await upstreamFailure(response)
    logger.warn('gateway', 'upstream rejected request', {
      model: plan.model,
      request: requestId,
      status: failure.status,
      code: failure.code,
      message: failure.message.slice(0, 300),
    })
    // The free lane sometimes answers "only available in OpenCode" during peak
    // hours; it is upstream policy, so make the reason explicit for the client.
    const restricted = /only\s+(?:be\s+)?(?:available|usable)\s+(?:in|for|to|within)\s+opencode|opencode[- ]only/i.test(failure.message)
    const message = restricted
      ? `${failure.message} (OpenCode 免费通道的高峰期限流，稍后重试或配置自己的 API Key)`
      : failure.message
    sendError(res, new GatewayError(message, {
      status: failure.status,
      type: 'upstream_error',
      code: failure.code,
    }), failure.retryAfterMs !== undefined ? { 'retry-after': String(Math.ceil(failure.retryAfterMs / 1000)) } : {})
    return
  }
  if (!response.body) {
    sendError(res, new GatewayError('Upstream returned an empty body.', { status: 502, type: 'upstream_error', code: 'empty_stream' }))
    return
  }

  const streamMeta: StreamMeta = { id: completionId(), created: Math.floor(Date.now() / 1000), model: plan.model }
  const events = relayEvents({
    body: response.body,
    signal,
    callerNameFor: plan.callerNameFor,
    dropAnchorCalls: plan.dropAnchorCalls,
    onMalformed: () => logger.debug('gateway', 'ignored malformed SSE event', { request: requestId }),
  })

  if (!plan.stream) {
    try {
      const assembled = await collectEvents(events)
      sendJson(res, 200, completionPayload(streamMeta, assembled))
      logger.info('gateway', 'chat complete', {
        model: plan.model,
        request: requestId,
        finish: assembled.finish,
        toolCalls: assembled.toolCalls.length,
        ms: Date.now() - started,
      })
    } catch (error) {
      const failure = failureResponse(error, config, clientAborted)
      logger.warn('gateway', 'chat failed', { model: plan.model, request: requestId, error: failure.message })
      if (!clientAborted) sendError(res, failure)
    }
    return
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()

  const write = (payload: unknown): void => {
    if (res.writableEnded) return
    res.write(`data: ${JSON.stringify(payload)}\n\n`)
  }

  let finished = false
  let pendingUsage: Usage | undefined
  try {
    write(chunkPayload(streamMeta, { role: 'assistant', content: '' }))
    for await (const event of events) {
      switch (event.kind) {
        case 'text':
          write(chunkPayload(streamMeta, { content: event.text }))
          break
        case 'reasoning':
          write(chunkPayload(streamMeta, { reasoning_content: event.text }))
          break
        case 'tool':
          write(chunkPayload(streamMeta, {
            tool_calls: [{
              index: event.index,
              ...(event.id !== undefined ? { id: event.id } : {}),
              type: 'function',
              function: {
                ...(event.name !== undefined ? { name: event.name } : {}),
                ...(event.arguments !== undefined ? { arguments: event.arguments } : {}),
              },
            }],
          }))
          break
        case 'usage':
          pendingUsage = event.usage
          break
        case 'finish':
          write(chunkPayload(streamMeta, {}, event.reason))
          finished = true
          break
      }
    }
    if (plan.includeUsage && pendingUsage) write(usageChunkPayload(streamMeta, pendingUsage))
    if (!finished) write(chunkPayload(streamMeta, {}, 'stop'))
    if (!res.writableEnded) {
      res.write('data: [DONE]\n\n')
      res.end()
    }
    logger.info('gateway', 'chat stream complete', {
      model: plan.model,
      request: requestId,
      ms: Date.now() - started,
    })
  } catch (error) {
    if (clientAborted) {
      if (!res.writableEnded) res.end()
      return
    }
    const failure = failureResponse(error, config, clientAborted)
    logger.warn('gateway', 'chat stream failed', {
      model: plan.model,
      request: requestId,
      error: failure.message,
      started: true,
    })
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify(errorBody(failure))}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    }
  }
}

async function handleModels(res: http.ServerResponse, deps: GatewayDeps): Promise<void> {
  const signal = AbortSignal.timeout(20_000)
  const models = await deps.catalog.list(signal)
  sendJson(res, 200, modelListing(models))
}

export function createGatewayServer(deps: GatewayDeps): http.Server {
  const { config, logger } = deps
  // Traffic counters are the only way the plugin can tell whether the provider
  // entry actually points at this listener (the host never exposes baseUrl).
  let requests = 0
  let lastRequestAt = 0
  // The host sends requests to whatever address the provider entry holds, so the
  // last Host header is the closest thing to reading that address back.
  let lastHost = ''

  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET'
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    const path = url.pathname.replace(/\/+$/, '') || '/'

    // Off by default: without an API key, permissive CORS would let any web page
    // in the browser spend the local free-tier quota.
    if (config.cors) {
      for (const [name, value] of Object.entries(CORS_HEADERS)) res.setHeader(name, value)
    }

    if (method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (path.startsWith('/v1') && req.headers['x-ocg-internal'] !== '1') {
      requests += 1
      lastRequestAt = Date.now()
      if (typeof req.headers.host === 'string') lastHost = req.headers.host
    }

    if (method === 'GET' && (path === '/healthz' || path === '/health')) {
      sendJson(res, 200, { status: 'ok', version: GATEWAY_VERSION, requests, lastRequestAt, lastHost })
      return
    }

    if (method === 'GET' && path === '/') {
      sendJson(res, 200, {
        object: 'gateway',
        version: GATEWAY_VERSION,
        endpoints: ['/v1/models', '/v1/chat/completions', '/healthz'],
      })
      return
    }

    if (!path.startsWith('/v1')) {
      sendJson(res, 404, errorBody(new GatewayError('Not found.', { status: 404, type: 'invalid_request_error', code: 'not_found' })))
      return
    }

    try {
      authorize(req, config)
    } catch (error) {
      sendError(res, error as GatewayError)
      return
    }

    const route = path.slice(3) // strip "/v1"
    const task = (async () => {
      if (method === 'GET' && (route === '/models' || route === '/models/')) {
        await handleModels(res, deps)
        return
      }
      if (method === 'GET' && route.startsWith('/models/')) {
        const id = decodeURIComponent(route.slice('/models/'.length))
        const models = await deps.catalog.list(AbortSignal.timeout(20_000))
        const model = models.find(entry => entry.id === id)
        if (!model) {
          throw new GatewayError(`The model "${id}" does not exist.`, { status: 404, type: 'invalid_request_error', code: 'model_not_found' })
        }
        sendJson(res, 200, modelListing([model]).data)
        return
      }
      if (method === 'POST' && (route === '/chat/completions' || route === '/completions')) {
        await handleChat(req, res, deps)
        return
      }
      throw new GatewayError(`Unknown endpoint ${method} ${path}.`, { status: 404, type: 'invalid_request_error', code: 'not_found' })
    })()

    void task.catch((error: unknown) => {
      const failure = error instanceof GatewayError
        ? error
        : new GatewayError(error instanceof Error ? error.message : 'Internal gateway error.', {
          status: 500, type: 'server_error', code: 'internal_error',
        })
      if (failure.status >= 500) logger.error('gateway', 'request failed', { path, status: failure.status, error: failure.message })
      else logger.info('gateway', 'request rejected', { path, status: failure.status, code: failure.code })
      if (!res.headersSent) sendError(res, failure)
      else if (!res.writableEnded) res.end()
    })
  })

  server.on('clientError', (error, socket) => {
    logger.debug('gateway', 'client error', { error: error.message })
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
  })

  return server
}
