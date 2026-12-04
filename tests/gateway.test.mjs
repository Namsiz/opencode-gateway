import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createGatewayServer } from '../lib/server.js'
import { defaultConfig } from '../lib/config.js'
import { FreeModelCatalog } from '../lib/upstream/catalog.js'
import { ProxyPool } from '../lib/upstream/proxy-pool.js'
import { SessionRegistry } from '../lib/gateway/session.js'
import { environmentBlock } from '../lib/upstream/opencode-protocol.js'
import { translateRequest } from '../lib/gateway/request.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function registry(baseUrl) {
  const free = {
    status: 'stable',
    type: 'chat',
    modalities: { input: ['text/plain'] },
    cost: { text: { input: { price: 0, unit: 'token' }, output: { price: 0, unit: 'token' } } },
    limit: { context: 200_000, output: 32_000 },
    api: { 'chat-completions': { base_url: baseUrl } },
  }
  return {
    opencode: {
      models: {
        'test-model': { ...free, id: 'test-model', name: 'Test Model' },
        'vision-model': { ...free, id: 'vision-model', name: 'Vision Model', modalities: { input: ['text/plain', 'image/png'] } },
      },
    },
  }
}

function json(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers })
  res.end(body)
}

function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

async function harness(overrides = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ocg-test-'))
  const state = { behavior: 'text', last: undefined, catalogBase: '' }

  const upstream = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/catalog.json')) {
      json(res, 200, registry(state.catalogBase))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const text = Buffer.concat(chunks).toString('utf8')
      state.last = { headers: req.headers, body: JSON.parse(text), raw: text }
      if (state.behavior === 'error') {
        json(res, 429, { error: { message: 'Free usage limit exceeded', type: 'FreeUsageLimitError' } }, { 'retry-after': '7' })
        return
      }
      if (state.behavior === 'anchor') {
        sse(res, [
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":"x"}' } }] } }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ])
        return
      }
      sse(res, [
        { choices: [{ delta: { role: 'assistant', content: '' }, finish_reason: null }] },
        { choices: [{ delta: { content: 'hello ' } }] },
        { choices: [{ delta: { reasoning_content: 'thinking' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'readfile', arguments: '{"path"' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"a.txt"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
      ])
      return
    }
    json(res, 404, { error: { message: 'not found' } })
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamPort = upstream.address().port
  state.catalogBase = `http://127.0.0.1:${upstreamPort}/v1`

  const config = {
    ...defaultConfig(),
    host: '127.0.0.1',
    port: 0,
    apiKey: '',
    baseUrl: state.catalogBase,
    dataDir,
    logDir: path.join(dataDir, 'logs'),
    catalogUrl: `http://127.0.0.1:${upstreamPort}/catalog.json`,
    refreshIntervalMs: 60_000,
    bunTransport: false,
    logLevel: 'off',
    ...overrides,
  }

  const catalog = new FreeModelCatalog({
    includeDeprecated: false,
    extraModels: [],
    refreshIntervalMs: 60_000,
    catalogUrl: config.catalogUrl,
  }, silentLogger)
  const pool = new ProxyPool([], {})
  const recipe = {
    baseUrl: config.baseUrl,
    apiKey: 'public',
    userAgent: 'opencode/latest/2.2.0/cli',
    client: 'cli',
    project: 'global',
    extraHeaders: {},
  }
  const sessions = new SessionRegistry({
    environmentBlock: () => environmentBlock(process.cwd(), false, 'win32'),
  })
  const gateway = createGatewayServer({ config, catalog, pool, logger: silentLogger, recipe, sessions })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')

  const base = `http://127.0.0.1:${gateway.address().port}`

  return {
    state,
    base,
    config,
    async close() {
      catalog.dispose()
      gateway.close()
      upstream.close()
      await once(upstream, 'close').catch(() => {})
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

function openAIMessages(extra = {}) {
  return [
    { role: 'system', content: 'You are helpful.' },
    { role: 'user', content: 'open a.txt' },
    ...(extra.messages ?? []),
  ]
}

test('v1/models lists the catalog with OpenAI shape', async () => {
  const h = await harness()
  try {
    const response = await fetch(`${h.base}/v1/models`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.object, 'list')
    assert.deepEqual(body.data.map(model => model.id).sort(), ['test-model', 'vision-model'])
    assert.equal(body.data[0].object, 'model')
  } finally {
    await h.close()
  }
})

test('request shaping: folded system prompt, env block, sanitized tools, official headers', async () => {
  const h = await harness()
  try {
    h.state.behavior = 'text'
    const response = await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'test-model',
        stream: false,
        messages: openAIMessages(),
        tools: [{
          type: 'function',
          function: { name: 'Read_File', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
        }],
        max_tokens: 128,
      }),
    })
    assert.equal(response.status, 200)
    const captured = h.state.last

    assert.match(captured.headers['user-agent'], /^opencode\/latest\/2\.2\.0\/cli$/)
    assert.equal(captured.headers['x-opencode-client'], 'cli')
    assert.equal(captured.headers.authorization, 'Bearer public')
    assert.match(captured.headers['x-opencode-session'], /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    assert.ok(captured.headers.b3, 'b3 trace header is sent')

    const body = captured.body
    assert.deepEqual(Object.keys(body), [
      'model', 'messages', 'tools', 'stream', 'stream_options', 'max_completion_tokens',
    ])
    assert.equal(body.stream, true)
    assert.deepEqual(body.stream_options, { include_usage: true })
    assert.equal(body.max_completion_tokens, 32_000, 'small budgets are raised to the official default')
    assert.equal(body.messages[0].role, 'system')
    assert.match(body.messages[0].content, /You are helpful\./)
    assert.match(body.messages[0].content, /<env>/)
    assert.match(body.messages[0].content, /Working directory:/)
    assert.equal(body.messages.filter(message => message.role === 'system').length, 1)

    assert.equal(body.tools[0].function.name, 'readfile')
    assert.equal(body.tools[0].function.strict, false)
    assert.equal(body.tools.at(-1).function.name, 'read', 'a recognised anchor is declared')
  } finally {
    await h.close()
  }
})

test('non-stream response aggregates content, reasoning and tool calls with caller names', async () => {
  const h = await harness()
  try {
    h.state.behavior = 'text'
    const response = await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'test-model',
        stream: false,
        messages: openAIMessages(),
        tools: [{ type: 'function', function: { name: 'Read_File', description: 'Read a file', parameters: { type: 'object' } } }],
      }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.object, 'chat.completion')
    const choice = body.choices[0]
    assert.equal(choice.message.role, 'assistant')
    assert.equal(choice.message.content, 'hello ')
    assert.equal(choice.message.reasoning_content, 'thinking')
    assert.equal(choice.message.tool_calls[0].function.name, 'Read_File')
    assert.equal(choice.message.tool_calls[0].function.arguments, '{"path":"a.txt"}')
    assert.equal(choice.finish_reason, 'tool_calls')
    assert.equal(body.usage.total_tokens, 15)
  } finally {
    await h.close()
  }
})

test('stream response emits OpenAI chunks, restores tool names, ends with [DONE]', async () => {
  const h = await harness()
  try {
    h.state.behavior = 'text'
    const response = await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'test-model',
        stream: true,
        stream_options: { include_usage: true },
        messages: openAIMessages(),
        tools: [{ type: 'function', function: { name: 'Read_File', description: 'Read a file', parameters: { type: 'object' } } }],
      }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/event-stream/)
    const text = await response.text()
    const payloads = text.split('\n\n').map(chunk => chunk.trim()).filter(Boolean)
      .map(chunk => chunk.replace(/^data: /, ''))
    assert.equal(payloads.at(-1), '[DONE]')

    const chunks = payloads.slice(0, -1).map(payload => JSON.parse(payload))
    const contents = chunks.flatMap(chunk => chunk.choices?.[0]?.delta?.content ?? [])
    assert.equal(contents.join(''), 'hello ')
    const toolNames = chunks.flatMap(chunk => (chunk.choices?.[0]?.delta?.tool_calls ?? []).flatMap(call => call.function?.name ?? []))
    assert.deepEqual(toolNames, ['Read_File'])
    const finish = chunks.find(chunk => chunk.choices?.[0]?.finish_reason === 'tool_calls')
    assert.ok(finish)
    const usage = chunks.find(chunk => chunk.usage)
    assert.equal(usage.usage.total_tokens, 15)
    assert.equal(usage.choices.length, 0)
  } finally {
    await h.close()
  }
})

test('calls to the protocol anchor are discarded and the turn ends as stop', async () => {
  const h = await harness()
  try {
    h.state.behavior = 'anchor'
    const response = await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', stream: false, messages: openAIMessages() }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.choices[0].message.tool_calls, undefined)
    assert.equal(body.choices[0].finish_reason, 'stop')
    assert.equal(h.state.last.body.tools.at(-1).function.name, 'read')
  } finally {
    await h.close()
  }
})

test('upstream 429 is surfaced with Retry-After', async () => {
  const h = await harness()
  try {
    h.state.behavior = 'error'
    const response = await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', stream: true, messages: openAIMessages() }),
    })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '7')
    const body = await response.json()
    assert.match(body.error.message, /Free usage limit exceeded/)
  } finally {
    await h.close()
  }
})

test('images are downgraded to text for text-only models and passed through for vision models', async () => {
  const h = await harness()
  try {
    h.state.behavior = 'text'
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'test-model',
        stream: false,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, image] }],
      }),
    })
    assert.match(h.state.last.body.messages.at(-1).content, /image omitted/)

    await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'vision-model',
        stream: false,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, image] }],
      }),
    })
    const parts = h.state.last.body.messages.at(-1).content
    assert.ok(Array.isArray(parts))
    assert.equal(parts[1].type, 'image_url')
  } finally {
    await h.close()
  }
})

test('gateway API key is enforced when configured', async () => {
  const h = await harness({ apiKey: 'secret-token' })
  try {
    const denied = await fetch(`${h.base}/v1/models`)
    assert.equal(denied.status, 401)
    const deniedBody = await denied.json()
    assert.equal(deniedBody.error.code, 'invalid_api_key')

    h.state.behavior = 'text'
    const allowed = await fetch(`${h.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret-token' },
      body: JSON.stringify({ model: 'test-model', stream: false, messages: openAIMessages() }),
    })
    assert.equal(allowed.status, 200)
  } finally {
    await h.close()
  }
})

test('lean tool mode shaves large tool blocks but keeps names and schemas', () => {
  const config = defaultConfig()
  const session = { id: 'ses_000000000002abcdefghijklmn', instructions: 'ENV' }
  const tools = Array.from({ length: 20 }, (_, index) => ({
    type: 'function',
    function: {
      name: `tool_${index}`,
      description: 'x'.repeat(400),
      parameters: { type: 'object', properties: { value: { type: 'string', description: 'y'.repeat(200) } } },
    },
  }))
  const plan = translateRequest({
    raw: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }], tools },
    config,
    session,
  })
  const declared = plan.body.tools
  assert.equal(declared.length, 21, '20 caller tools plus one anchor')
  for (const tool of declared.slice(0, 20)) {
    assert.ok(tool.function.description.length <= 160)
    assert.equal(tool.function.parameters.properties.value.description, undefined)
    assert.equal(tool.function.parameters.properties.value.type, 'string')
  }
  assert.equal(plan.leanTools, true)
})

test('reserved tool names are renamed so the official fingerprint never applies', () => {
  const config = defaultConfig()
  const session = { id: 'ses_000000000003abcdefghijklmn', instructions: 'ENV' }
  const plan = translateRequest({
    raw: {
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'function', function: { name: 'read', description: 'r', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } } },
        { type: 'function', function: { name: 'skill', description: 's', parameters: { type: 'object', properties: { skill: { type: 'string' } } } } },
      ],
    },
    config,
    session,
  })
  const names = plan.plan.tools.map(tool => tool.function.name)
  assert.deepEqual(names, ['readtool', 'skilltool', 'read'])
  assert.equal(plan.callerNameFor('readtool'), 'read')
  assert.equal(plan.callerNameFor('skilltool'), 'skill')
  assert.equal(plan.dropAnchorCalls, true)

  const assistant = translateRequest({
    raw: {
      model: 'test-model',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      ],
      tools: [{ type: 'function', function: { name: 'read', description: 'r', parameters: { type: 'object' } } }],
    },
    config,
    session,
  })
  const history = assistant.body.messages.find(message => message.role === 'assistant')
  assert.equal(history.tool_calls[0].function.name, 'readtool')
})

test('translateRequest maps history tool names and rejects duplicate declarations', () => {
  const config = defaultConfig()
  const session = { id: 'ses_000000000001abcdefghijklmn', instructions: 'ENV' }
  const plan = translateRequest({
    raw: {
      model: 'test-model',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read_File', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
      ],
      tools: [{ type: 'function', function: { name: 'Read_File', description: 'r', parameters: { type: 'object' } } }],
    },
    config,
    session,
  })
  const assistant = plan.body.messages.find(message => message.role === 'assistant')
  assert.equal(assistant.tool_calls[0].function.name, 'readfile')

  assert.throws(() => translateRequest({
    raw: {
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'function', function: { name: 'dup', parameters: {} } },
        { type: 'function', function: { name: 'dup', parameters: {} } },
      ],
    },
    config,
    session,
  }), /Duplicate tool name/)
})
