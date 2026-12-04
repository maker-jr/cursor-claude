import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/http/app'
import { resetModelIdCache } from '../../src/http/routes/messages'
import type {
  AnthropicClient,
  AnthropicFetchOptions,
  AnthropicFetchResponse,
} from '../../src/ports/anthropic-client'
import type { RequestCapture } from '../../src/ports/request-capture'
import {
  fakeOAuthClient,
  fixedClock,
  inMemoryCredentialStore,
  silentLogger,
} from '../helpers/fake-deps'

const NOW = 2_000_000
const VALID_CREDS = {
  type: 'oauth' as const,
  refresh: 'r',
  access: 'access-valid',
  expires: NOW + 3_600_000,
}
const STALE_CREDS = {
  type: 'oauth' as const,
  refresh: 'rt-old',
  access: 'access-stale',
  expires: NOW - 1,
}

const OK_JSON: AnthropicFetchResponse = {
  ok: true,
  status: 200,
  headers: {},
  body: null,
  json: {
    id: 'msg_1',
    model: 'claude-sonnet-4-5',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  },
}

interface ScriptedClient extends AnthropicClient {
  sendCalls: AnthropicFetchOptions[]
  modelsCalls: number
}

function scriptedClient(opts: {
  responses?: Array<AnthropicFetchResponse | Error>
  fetchModels?: () => unknown
}): ScriptedClient {
  const sendCalls: AnthropicFetchOptions[] = []
  let modelsCalls = 0
  const client: ScriptedClient = {
    sendCalls,
    get modelsCalls() {
      return modelsCalls
    },
    async sendMessages(o) {
      sendCalls.push(o)
      const scripted = opts.responses?.[sendCalls.length - 1] ?? OK_JSON
      if (scripted instanceof Error) throw scripted
      return scripted
    },
    async fetchModels() {
      modelsCalls++
      if (opts.fetchModels) return opts.fetchModels()
      return { anthropic: { models: {} } }
    },
  }
  return client
}

function makeApp(overrides: {
  anthropic: AnthropicClient
  capture?: RequestCapture
  credentialStore?: ReturnType<typeof inMemoryCredentialStore>
  oauth?: ReturnType<typeof fakeOAuthClient>
}) {
  return createApp({
    anthropic: overrides.anthropic,
    oauth: overrides.oauth ?? fakeOAuthClient(),
    credentialStore:
      overrides.credentialStore ??
      inMemoryCredentialStore({ 'auth:anthropic': VALID_CREDS }),
    clock: fixedClock(NOW),
    logger: silentLogger(),
    getExpectedApiKey: () => 'test-key',
    capture: overrides.capture,
  })
}

function chatRequest(body?: Record<string, unknown>): Request {
  return new Request('http://localhost/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer test-key',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'hi' }],
      ...body,
    }),
  })
}

beforeEach(() => {
  resetModelIdCache()
})

describe('upstream retry', () => {
  it('retries retryable statuses before any bytes are sent, then succeeds', async () => {
    const anthropic = scriptedClient({
      responses: [
        { ok: false, status: 529, headers: {}, body: null, errorText: 'overloaded' },
        { ok: false, status: 500, headers: {}, body: null, errorText: 'ise' },
        OK_JSON,
      ],
    })
    const app = makeApp({ anthropic })
    const res = await app.fetch(chatRequest())
    expect(res.status).toBe(200)
    expect(anthropic.sendCalls).toHaveLength(3)
  })

  it('does not retry non-retryable statuses', async () => {
    const anthropic = scriptedClient({
      responses: [
        { ok: false, status: 400, headers: {}, body: null, errorText: 'bad request' },
      ],
    })
    const app = makeApp({ anthropic })
    const res = await app.fetch(chatRequest())
    expect(res.status).toBe(400)
    expect(anthropic.sendCalls).toHaveLength(1)
  })

  it('retries network errors and gives up after the retry budget', async () => {
    const anthropic = scriptedClient({
      responses: [
        new Error('socket hang up'),
        new Error('socket hang up'),
        new Error('socket hang up'),
      ],
    })
    const app = makeApp({ anthropic })
    const res = await app.fetch(chatRequest())
    expect(res.status).toBe(500)
    expect(anthropic.sendCalls).toHaveLength(3)
  })
})

describe('token caching and single-flight refresh', () => {
  it('refreshes once for concurrent requests with a stale token', async () => {
    let refreshCalls = 0
    const oauth = fakeOAuthClient({
      onRefresh: () => {
        refreshCalls++
        return {
          access_token: 'access-new',
          refresh_token: 'rt-new',
          expires_in: 3600,
        }
      },
    })
    const store = inMemoryCredentialStore({ 'auth:anthropic': STALE_CREDS })
    const anthropic = scriptedClient({})
    const app = makeApp({ anthropic, credentialStore: store, oauth })

    const responses = await Promise.all([
      app.fetch(chatRequest()),
      app.fetch(chatRequest()),
      app.fetch(chatRequest()),
    ])
    for (const res of responses) expect(res.status).toBe(200)
    expect(refreshCalls).toBe(1)
    for (const call of anthropic.sendCalls) {
      expect(call.accessToken).toBe('access-new')
    }
    expect(store.data['auth:anthropic'].access).toBe('access-new')
  })

  it('serves subsequent requests from the in-memory token cache without a store read', async () => {
    const store = inMemoryCredentialStore({ 'auth:anthropic': VALID_CREDS })
    let getCalls = 0
    const countingStore: typeof store = {
      ...store,
      async get(key) {
        getCalls++
        return store.get(key)
      },
    }
    const anthropic = scriptedClient({})
    const app = makeApp({ anthropic, credentialStore: countingStore })

    await app.fetch(chatRequest())
    await app.fetch(chatRequest())
    await app.fetch(chatRequest())
    expect(getCalls).toBe(1)
  })
})

describe('response header pass-through', () => {
  it('does not forward upstream body-framing headers', async () => {
    const anthropic = scriptedClient({
      responses: [
        {
          ...OK_JSON,
          headers: {
            'content-length': '99999',
            'transfer-encoding': 'chunked',
            'content-encoding': 'gzip',
            'request-id': 'req_abc',
          },
        },
      ],
    })
    const app = makeApp({ anthropic })
    const res = await app.fetch(chatRequest())
    expect(res.status).toBe(200)
    expect(res.headers.get('request-id')).toBe('req_abc')
    expect(res.headers.get('content-length')).not.toBe('99999')
    expect(res.headers.get('content-encoding')).toBeNull()
  })
})

describe('mid-stream failures', () => {
  it('emits an error chunk and [DONE] when the upstream stream dies midway', async () => {
    const encoder = new TextEncoder()
    const events = [
      'data: {"type":"message_start","message":{"id":"msg_x","model":"claude-sonnet-4-5","usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}\n\n',
    ]
    // Pull-based so both events are actually delivered before the error;
    // controller.error() would discard anything still queued.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = events.shift()
        if (next !== undefined) controller.enqueue(encoder.encode(next))
        else controller.error(new Error('connection reset'))
      },
    })
    const anthropic = scriptedClient({
      responses: [
        {
          ok: true,
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          body,
        },
      ],
    })
    const app = makeApp({ anthropic })
    const res = await app.fetch(chatRequest({ stream: true }))
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain('Hel')
    expect(text).toContain('proxy_stream_error')
    expect(text).toContain('data: [DONE]')
  })
})

describe('stream keepalive', () => {
  it('emits SSE comment heartbeats while the upstream is silent', async () => {
    vi.useFakeTimers()
    try {
      const encoder = new TextEncoder()
      let releaseRest: () => void = () => {}
      const restGate = new Promise<void>((resolve) => {
        releaseRest = resolve
      })
      let pullCount = 0
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          pullCount++
          if (pullCount === 1) {
            controller.enqueue(
              encoder.encode(
                'data: {"type":"message_start","message":{"id":"msg_x","model":"claude-sonnet-4-5","usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
                  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}\n\n',
              ),
            )
          } else if (pullCount === 2) {
            // Simulate a long thinking pause: nothing arrives until released.
            await restGate
            controller.enqueue(
              encoder.encode('data: {"type":"message_stop"}\n\n'),
            )
          } else {
            controller.close()
          }
        },
      })
      const anthropic = scriptedClient({
        responses: [
          {
            ok: true,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            body,
          },
        ],
      })
      const app = makeApp({ anthropic })
      const res = await app.fetch(chatRequest({ stream: true }))
      expect(res.status).toBe(200)

      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let received = ''
      while (!received.includes('Hel')) {
        const { done, value } = await reader.read()
        if (done) break
        received += decoder.decode(value, { stream: true })
      }

      // Upstream is now silent; after >15s of fake time a heartbeat must
      // reach the client so tunnels don't declare the connection idle.
      const pendingRead = reader.read()
      await vi.advanceTimersByTimeAsync(20_000)
      const { value } = await pendingRead
      received += decoder.decode(value, { stream: true })
      expect(received).toContain(': keepalive')

      releaseRest()
      while (true) {
        const { done, value: chunk } = await reader.read()
        if (done) break
        received += decoder.decode(chunk, { stream: true })
      }
      expect(received).toContain('data: [DONE]')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('model-id catalog resilience', () => {
  it('falls back to static ids when models.dev fails, without refetching per request', async () => {
    const anthropic = scriptedClient({
      fetchModels: () => {
        throw new Error('models.dev unreachable')
      },
    })
    const app = makeApp({ anthropic })

    const first = await app.fetch(chatRequest({ model: 'claude-sonnet-4-5-thinking' }))
    expect(first.status).toBe(200)
    // Suffix normalisation still worked via the static fallback catalog.
    expect(
      (anthropic.sendCalls[0].body as { model: string }).model,
    ).toBe('claude-sonnet-4-5')

    const second = await app.fetch(chatRequest())
    expect(second.status).toBe(200)
    // The failure is negatively cached: no per-request refetch storm.
    expect(anthropic.modelsCalls).toBe(1)
  })

  it('normalizes a Claude 5 model with suffixes into a valid upstream request', async () => {
    const anthropic = scriptedClient({
      fetchModels: () => {
        throw new Error('models.dev unreachable')
      },
    })
    const app = makeApp({ anthropic })

    const res = await app.fetch(
      chatRequest({ model: 'claude-opus-5-thinking-high', temperature: 0.7 }),
    )
    expect(res.status).toBe(200)

    const sent = anthropic.sendCalls[0].body as Record<string, unknown>
    expect(sent.model).toBe('claude-opus-5')
    // budget_tokens and temperature are hard 400s on claude-opus-5.
    expect(sent.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(sent.output_config).toEqual({ effort: 'high' })
    expect(sent.temperature).toBeUndefined()
  })
})

describe('fast mode', () => {
  const failingModels = () => {
    throw new Error('models.dev unreachable')
  }

  it("maps Cursor's fast toggle (service_tier=priority) to speed=fast", async () => {
    const anthropic = scriptedClient({ fetchModels: failingModels })
    const app = makeApp({ anthropic })
    const res = await app.fetch(
      chatRequest({ model: 'claude-opus-5-5', service_tier: 'priority' }),
    )
    expect(res.status).toBe(200)
    const sent = anthropic.sendCalls[0].body as Record<string, unknown>
    expect(sent.speed).toBe('fast')
    expect(sent.service_tier).toBeUndefined()
    expect(anthropic.sendCalls[0].betas).toEqual([])
  })

  it("handles Cursor's fast model name (claude-opus-5-5-high-fast)", async () => {
    const anthropic = scriptedClient({ fetchModels: failingModels })
    const app = makeApp({ anthropic })
    const res = await app.fetch(chatRequest({ model: 'claude-opus-5-5-high-fast' }))
    expect(res.status).toBe(200)
    const call = anthropic.sendCalls[0]
    const sent = call.body as Record<string, unknown>
    expect(sent.model).toBe('claude-opus-5-5')
    expect(sent.speed).toBe('fast')
    expect(sent.output_config).toEqual({ effort: 'high' })
    expect(call.betas).toEqual([])
  })

  it('honors a -fast model suffix and adds the beta for preview models', async () => {
    const anthropic = scriptedClient({ fetchModels: failingModels })
    const app = makeApp({ anthropic })
    await app.fetch(chatRequest({ model: 'claude-opus-5-thinking-high-fast' }))
    const call = anthropic.sendCalls[0]
    const sent = call.body as Record<string, unknown>
    expect(sent.model).toBe('claude-opus-5')
    expect(sent.speed).toBe('fast')
    expect(call.betas).toEqual(['fast-mode-2026-02-01'])
  })

  it('does not send speed to a model without fast mode', async () => {
    const anthropic = scriptedClient({ fetchModels: failingModels })
    const app = makeApp({ anthropic })
    const res = await app.fetch(
      chatRequest({ model: 'claude-sonnet-5-5', service_tier: 'priority' }),
    )
    expect(res.status).toBe(200)
    expect((anthropic.sendCalls[0].body as Record<string, unknown>).speed).toBeUndefined()
  })

  it('falls back to standard speed when fast mode is rate limited', async () => {
    const anthropic = scriptedClient({
      fetchModels: failingModels,
      responses: [
        { ok: false, status: 429, headers: {}, body: null, errorText: 'rate_limit_error' },
        OK_JSON,
      ],
    })
    const app = makeApp({ anthropic })
    const res = await app.fetch(
      chatRequest({ model: 'claude-opus-5', service_tier: 'priority' }),
    )
    expect(res.status).toBe(200)
    expect(anthropic.sendCalls).toHaveLength(2)
    expect((anthropic.sendCalls[0].body as Record<string, unknown>).speed).toBe('fast')
    expect((anthropic.sendCalls[1].body as Record<string, unknown>).speed).toBeUndefined()
    expect(anthropic.sendCalls[1].betas).toEqual([])
  })

  it('remembers "usage credits required" and skips fast mode on later requests', async () => {
    const credits: AnthropicFetchResponse = {
      ok: false,
      status: 429,
      headers: {},
      body: null,
      errorText:
        '{"type":"error","error":{"type":"rate_limit_error","message":"Usage credits are required for fast mode."}}',
    }
    const anthropic = scriptedClient({
      fetchModels: failingModels,
      responses: [credits, OK_JSON, OK_JSON],
    })
    const app = makeApp({ anthropic })
    await app.fetch(chatRequest({ model: 'claude-opus-5-5-high-fast' }))
    expect(anthropic.sendCalls).toHaveLength(2)

    // Second request goes straight to standard speed: one call, no speed.
    const res = await app.fetch(chatRequest({ model: 'claude-opus-5-5-high-fast' }))
    expect(res.status).toBe(200)
    expect(anthropic.sendCalls).toHaveLength(3)
    expect((anthropic.sendCalls[2].body as Record<string, unknown>).speed).toBeUndefined()
  })

  it('does not remember a plain capacity 429', async () => {
    const anthropic = scriptedClient({
      fetchModels: failingModels,
      responses: [
        { ok: false, status: 429, headers: {}, body: null, errorText: 'rate_limit_error' },
        OK_JSON,
        OK_JSON,
      ],
    })
    const app = makeApp({ anthropic })
    await app.fetch(chatRequest({ model: 'claude-opus-5-5-fast' }))
    await app.fetch(chatRequest({ model: 'claude-opus-5-5-fast' }))
    expect((anthropic.sendCalls[2].body as Record<string, unknown>).speed).toBe('fast')
  })

  it('falls back when the account is not entitled to fast mode', async () => {
    const anthropic = scriptedClient({
      fetchModels: failingModels,
      responses: [
        {
          ok: false,
          status: 400,
          headers: {},
          body: null,
          errorText: '{"error":{"message":"speed: fast mode is not available"}}',
        },
        OK_JSON,
      ],
    })
    const app = makeApp({ anthropic })
    const res = await app.fetch(
      chatRequest({ model: 'claude-opus-5-5', service_tier: 'priority' }),
    )
    expect(res.status).toBe(200)
    expect(anthropic.sendCalls).toHaveLength(2)
  })
})

describe('Cursor beta body features', () => {
  const failingModels = () => {
    throw new Error('models.dev unreachable')
  }
  const BINDING = { prefix_mismatch_behavior: 'drop_block' }

  it('forwards fallbacks and block_binding with their beta headers', async () => {
    const anthropic = scriptedClient({ fetchModels: failingModels })
    const app = makeApp({ anthropic })
    const res = await app.fetch(
      chatRequest({
        model: 'claude-fable-5-2',
        fallbacks: 'default',
        thinking: { type: 'adaptive', block_binding: BINDING },
      }),
    )
    expect(res.status).toBe(200)
    const call = anthropic.sendCalls[0]
    const sent = call.body as Record<string, unknown>
    expect(sent.fallbacks).toBe('default')
    expect(sent.thinking).toEqual({
      type: 'adaptive',
      block_binding: BINDING,
      display: 'summarized',
    })
    expect(call.betas).toEqual([
      'server-side-fallback-2026-07-01',
      'thinking-binding-controls-2026-08-01',
    ])
  })

  it('keeps block_binding when a -thinking model suffix sets adaptive thinking', async () => {
    const anthropic = scriptedClient({ fetchModels: failingModels })
    const app = makeApp({ anthropic })
    await app.fetch(
      chatRequest({
        model: 'claude-opus-5-5-thinking-high',
        thinking: { type: 'adaptive', block_binding: BINDING },
      }),
    )
    const sent = anthropic.sendCalls[0].body as Record<string, unknown>
    expect((sent.thinking as Record<string, unknown>).block_binding).toEqual(BINDING)
  })

  it('retries without a feature upstream rejects, and drops only its beta', async () => {
    const anthropic = scriptedClient({
      fetchModels: failingModels,
      responses: [
        {
          ok: false,
          status: 400,
          headers: {},
          body: null,
          errorText:
            '{"type":"error","error":{"type":"invalid_request_error","message":"thinking.adaptive.block_binding: Extra inputs are not permitted"}}',
        },
        OK_JSON,
      ],
    })
    const app = makeApp({ anthropic })
    const res = await app.fetch(
      chatRequest({
        model: 'claude-fable-5-2',
        fallbacks: 'default',
        thinking: { type: 'adaptive', block_binding: BINDING },
      }),
    )
    expect(res.status).toBe(200)
    expect(anthropic.sendCalls).toHaveLength(2)
    const retry = anthropic.sendCalls[1]
    const sent = retry.body as Record<string, unknown>
    expect((sent.thinking as Record<string, unknown>).block_binding).toBeUndefined()
    expect(sent.fallbacks).toBe('default')
    expect(retry.betas).toEqual(['server-side-fallback-2026-07-01'])
  })
})

describe('request capture', () => {
  it('records the raw request (minus auth) and the response block shapes', async () => {
    const entries: Array<Record<string, unknown>> = []
    const capture: RequestCapture = {
      location: 'memory',
      record: (e) => entries.push(JSON.parse(JSON.stringify(e))),
    }
    const anthropic = scriptedClient({
      responses: [
        {
          ...OK_JSON,
          json: {
            ...(OK_JSON.json as Record<string, unknown>),
            content: [
              { type: 'thinking', thinking: '', signature: 'sig' },
              { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} },
            ],
            stop_reason: 'tool_use',
          },
        },
      ],
    })
    const app = makeApp({ anthropic, capture })
    await app.fetch(chatRequest({ temperature: 0.5 }))

    expect(entries.map((e) => e.kind)).toEqual(['request', 'response'])
    const [req, res] = entries
    expect(req.id).toBe(res.id)
    // Captured before the proxy strips/rewrites anything.
    expect((req.body as Record<string, unknown>).temperature).toBe(0.5)
    expect((req.body as Record<string, unknown>).system).toBeUndefined()
    expect(req.headers).not.toHaveProperty('authorization')
    expect(res.blocks).toEqual([
      { type: 'thinking', signature: true },
      { type: 'tool_use', id: 'toolu_1', name: 'Read' },
    ])
  })
})

describe('thinking replay', () => {
  const failingModels = () => {
    throw new Error('models.dev unreachable')
  }
  const signedToolTurn: AnthropicFetchResponse = {
    ...OK_JSON,
    json: {
      ...(OK_JSON.json as Record<string, unknown>),
      model: 'claude-opus-5-5',
      content: [
        { type: 'thinking', thinking: 'plan', signature: 'SIG' },
        { type: 'tool_use', id: 'toolu_A', name: 'Read', input: { path: '/a' } },
      ],
      stop_reason: 'tool_use',
    },
  }
  const followUp = {
    model: 'claude-opus-5-5',
    thinking: { type: 'adaptive' },
    messages: [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '> **Thinking**\n> plan\n\n', cache_control: { type: 'ephemeral' } },
          { type: 'tool_use', id: 'toolu_A', name: 'Read', input: { path: '/a' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_A', content: 'file' }] },
    ],
  }

  it('restores the signed thinking of an earlier turn, with drop_block and its beta', async () => {
    const anthropic = scriptedClient({ fetchModels: failingModels, responses: [signedToolTurn, OK_JSON] })
    const app = makeApp({ anthropic })
    await app.fetch(chatRequest({ model: 'claude-opus-5-5', thinking: { type: 'adaptive' } }))
    await app.fetch(chatRequest(followUp))

    const call = anthropic.sendCalls[1]
    const sent = call.body as Record<string, unknown>
    const assistant = (sent.messages as Array<Record<string, unknown>>)[1]
    expect(assistant.content).toEqual([
      { type: 'thinking', thinking: 'plan', signature: 'SIG' },
      {
        type: 'tool_use',
        id: 'toolu_A',
        name: 'Read',
        input: { path: '/a' },
        cache_control: { type: 'ephemeral' },
      },
    ])
    expect((sent.thinking as Record<string, unknown>).block_binding).toEqual({
      prefix_mismatch_behavior: 'drop_block',
    })
    expect(call.betas).toContain('thinking-binding-controls-2026-08-01')
  })

  it('retries without the restored thinking if the API rejects it', async () => {
    const rejected: AnthropicFetchResponse = {
      ok: false,
      status: 400,
      headers: {},
      body: null,
      errorText:
        '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block"}}',
    }
    const anthropic = scriptedClient({
      fetchModels: failingModels,
      responses: [signedToolTurn, rejected, OK_JSON],
    })
    const app = makeApp({ anthropic })
    await app.fetch(chatRequest({ model: 'claude-opus-5-5', thinking: { type: 'adaptive' } }))
    const res = await app.fetch(chatRequest(followUp))
    expect(res.status).toBe(200)
    expect(anthropic.sendCalls).toHaveLength(3)
    const retried = anthropic.sendCalls[2].body as Record<string, unknown>
    const assistant = (retried.messages as Array<Record<string, unknown>>)[1]
    expect((assistant.content as Array<Record<string, unknown>>).map((b) => b.type)).toEqual([
      'tool_use',
    ])
  })
})

describe('client cancellation', () => {
  it('treats a cancel before the upstream responds as a non-error', async () => {
    const controller = new AbortController()
    const errors: string[] = []
    const anthropic: AnthropicClient = {
      async sendMessages() {
        controller.abort()
        // fetch rejects with the abort reason, which need not be an Error.
        throw undefined
      },
      async fetchModels() {
        return { anthropic: { models: {} } }
      },
    }
    const app = createApp({
      anthropic,
      oauth: fakeOAuthClient(),
      credentialStore: inMemoryCredentialStore({ 'auth:anthropic': VALID_CREDS }),
      clock: fixedClock(NOW),
      logger: { info: () => {}, warn: () => {}, error: (m) => errors.push(m) },
      getExpectedApiKey: () => 'test-key',
    })
    const req = new Request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] }),
      signal: controller.signal,
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(499)
    expect(errors).toEqual([])
  })
})
