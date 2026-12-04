/** Gateway errors rendered as OpenAI-style `{ error: { ... } }` payloads. */

export class GatewayError extends Error {
  readonly status: number
  readonly type: string
  readonly code: string | undefined
  readonly param: string | null

  constructor(
    message: string,
    options: { status?: number; type?: string; code?: string; param?: string | null } = {},
  ) {
    super(message)
    this.name = 'GatewayError'
    this.status = options.status ?? 400
    this.type = options.type ?? 'invalid_request_error'
    this.code = options.code
    this.param = options.param ?? null
  }
}

export function badRequest(message: string, code = 'invalid_request', param: string | null = null): GatewayError {
  return new GatewayError(message, { status: 400, type: 'invalid_request_error', code, param })
}

export function unauthorized(message = 'Missing or invalid gateway API key.'): GatewayError {
  return new GatewayError(message, { status: 401, type: 'authentication_error', code: 'invalid_api_key' })
}

export function upstreamError(message: string, status = 502, code = 'upstream_error'): GatewayError {
  return new GatewayError(message, { status, type: 'upstream_error', code })
}

export function errorBody(error: GatewayError): Record<string, unknown> {
  return {
    error: {
      message: error.message,
      type: error.type,
      param: error.param,
      code: error.code ?? null,
    },
  }
}
