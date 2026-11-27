import test from 'node:test'
import assert from 'node:assert/strict'
import { QwenAdapter, wireMessages, wireTools, tokenUsage, classifyFailure, thinkingParams, parseQuota } from '../adapter.js'
import { QwenOAuthError } from '../oauth.js'

const sse = body => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
const data = value => `data: ${JSON.stringify(value)}\n\n`

function mockClient(overrides = {}) {
  return {
    baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
    tokens: ['token-1'],
    calls: [],
    async getAccessToken(_signal, rejected) {
      this.calls.push(rejected)
      return this.tokens[Math.min(this.calls.length - 1, this.tokens.length - 1)]
    },
    async models() {
      return [{ id: 'qwen3.8-max', name: 'Qwen3.8-Max', contextWindow: 262144 }]
    },
    ...overrides,
  }
}

function options(extra = {}) {
  return {
    provider: 'qwen-oauth',
    model: 'qwen3.8-max',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...extra,
  }
}

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function withFetch(fn) {
  const original = globalThis.fetch
  globalThis.fetch = fn
  return () => { globalThis.fetch = original }
}

test('streams text with block lifecycle, usage and stop finish', async () => {
  const body = data({ choices: [{ delta: { content: 'Hel' } }] })
    + data({ choices: [{ delta: { content: 'lo' }, finish_reason: null }] })
    + data({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    + data({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })
    + 'data: [DONE]\n\n'
  const restore = withFetch(async () => sse(body))
  try {
    const chunks = await collect(new QwenAdapter(mockClient()).stream(options()))
    assert.deepEqual(chunks.map(chunk => chunk.type), [
      'block-start', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish',
    ])
    assert.equal(chunks[0].blockType, 'text')
    assert.equal(chunks[3].block.text, 'Hello')
    assert.deepEqual(chunks[4].usage, { inputTokens: 10, outputTokens: 4, totalTokens: 14 })
    assert.deepEqual(chunks[5].reason, { kind: 'stop' })
  } finally { restore() }
})

test('assembles streamed tool calls and finishes with tool-calls', async () => {
  const body = data({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'bash', arguments: '{"cmd":' } }] } }] })
    + data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"pwd"}' } }] }, finish_reason: 'tool_calls' }] })
    + 'data: [DONE]\n\n'
  const restore = withFetch(async () => sse(body))
  try {
    const chunks = await collect(new QwenAdapter(mockClient()).stream(options()))
    const end = chunks.find(chunk => chunk.type === 'block-end')
    assert.deepEqual(end.block, { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"cmd":"pwd"}' })
    assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
    const deltas = chunks.filter(chunk => chunk.type === 'tool-call-delta')
    assert.equal(deltas.length, 2)
    assert.equal(deltas[0].name, 'bash')
  } finally { restore() }
})

test('reasoning_content becomes a separate reasoning block', async () => {
  const body = data({ choices: [{ delta: { reasoning_content: 'think' } }] })
    + data({ choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] })
    + 'data: [DONE]\n\n'
  const restore = withFetch(async () => sse(body))
  try {
    const chunks = await collect(new QwenAdapter(mockClient()).stream(options()))
    const starts = chunks.filter(chunk => chunk.type === 'block-start')
    assert.deepEqual(starts.map(start => start.blockType), ['reasoning', 'text'])
    const reasoningEnd = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning')
    assert.equal(reasoningEnd.block.text, 'think')
  } finally { restore() }
})

test('cached prompt tokens are subtracted from input', () => {
  assert.deepEqual(tokenUsage({
    prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 60 },
    completion_tokens_details: { reasoning_tokens: 5 },
  }), { inputTokens: 40, outputTokens: 20, cacheReadTokens: 60, reasoningTokens: 5, totalTokens: 120 })
  assert.equal(tokenUsage(null), undefined)
})

test('401 triggers one token refresh retry', async () => {
  const client = mockClient({ tokens: ['stale', 'fresh'] })
  let seen = []
  const restore = withFetch(async (_url, init) => {
    seen.push(init.headers.authorization)
    return seen.length === 1
      ? new Response('{"error":{"message":"expired"}}', { status: 401, headers: { 'content-type': 'application/json' } })
      : sse(data({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
  })
  try {
    const chunks = await collect(new QwenAdapter(client).stream(options()))
    assert.deepEqual(seen, ['Bearer stale', 'Bearer fresh'])
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.deepEqual(client.calls, [undefined, 'stale'])
  } finally { restore() }
})

test('persistent 401 classifies as INVALID_CREDENTIAL', async () => {
  const restore = withFetch(async () => new Response('{"error":{"message":"bad token"}}', { status: 401 }))
  try {
    await assert.rejects(
      collect(new QwenAdapter(mockClient({ tokens: ['a', 'b'] })).stream(options())),
      error => error.code === 'INVALID_CREDENTIAL' && error.failure.status === 401,
    )
  } finally { restore() }
})

test('error classification covers rate limit, context overflow and quota', () => {
  assert.equal(classifyFailure(429, '{"error":{"message":"Requests rate limit exceeded"}}').code, 'RATE_LIMIT')
  assert.equal(classifyFailure(400, '{"error":{"message":"This model\'s maximum context length is 262144 tokens. However, your messages resulted in 300000 tokens."}}').code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(classifyFailure(403, '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota."}}').code, 'QUOTA')
  assert.equal(classifyFailure(503, 'upstream unavailable').code, 'SERVER')
})

test('empty stream fails with EMPTY_RESPONSE', async () => {
  const restore = withFetch(async () => sse('data: [DONE]\n\n'))
  try {
    await assert.rejects(
      collect(new QwenAdapter(mockClient()).stream(options())),
      error => error.code === 'EMPTY_RESPONSE',
    )
  } finally { restore() }
})

test('wire messages map roles, tool calls and results; developer is skipped', () => {
  const messages = wireMessages({
    system: 'sys',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'inner' }] },
      { role: 'developer', content: [{ type: 'tool-addition', toolName: 'x' }] },
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'using' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'done' }] },
    ],
  })
  assert.deepEqual(messages, [
    { role: 'system', content: 'sys' },
    { role: 'system', content: 'inner' },
    { role: 'user', content: 'go' },
    { role: 'assistant', content: 'using', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'done' },
  ])
})

test('text-only projection replaces image and file blocks in the wire request', async () => {
  let captured
  const restore = withFetch(async (_url, init) => {
    captured = JSON.parse(init.body)
    return sse(data({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
  })
  try {
    await collect(new QwenAdapter(mockClient()).stream(options({
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'see ' },
          { type: 'image', attachment: { attachmentId: 'sha256:abcdef1234567890', mediaType: 'image/png', bytes: 10, width: 1, height: 1 } },
          { type: 'file', attachment: { attachmentId: 'sha256:fedcba0987654321', name: 'notes.txt', bytes: 42 } },
        ],
      }],
    })))
    const content = captured.messages[0].content
    assert.match(content, /see /)
    assert.match(content, /image omitted because this model accepts text only/)
    assert.match(content, /File "notes\.txt" \(42 bytes/)
  } finally { restore() }
})

test('tools map to OpenAI function declarations', () => {
  assert.deepEqual(wireTools([{ name: 'bash', description: 'run', parameters: { type: 'object' } }]), [
    { type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } },
  ])
})

test('listModels and resolveModel use the client catalog', async () => {
  const adapter = new QwenAdapter(mockClient())
  const models = await adapter.listModels()
  assert.deepEqual(models, [{ provider: 'qwen-oauth', id: 'qwen3.8-max', name: 'Qwen3.8-Max', description: undefined, inputModalities: ['text'] }])
  const resolved = await adapter.resolveModel('qwen-oauth', 'qwen3.8-max')
  assert.deepEqual(resolved.context, { contextWindow: 262144 })
  await assert.rejects(adapter.resolveModel('qwen-oauth', 'nope'), error => error.code === 'UNKNOWN_MODEL')
  assert.deepEqual(await adapter.listModels('other-provider'), [])
})

test('thinkingParams maps efforts to enable_thinking and thinking_budget', () => {
  assert.deepEqual(thinkingParams('qwen3.8-max', undefined), {})
  assert.deepEqual(thinkingParams('qwen3.8-max', 'low'), { enable_thinking: true, thinking_budget: 4096 })
  assert.deepEqual(thinkingParams('qwen3.8-max', 'medium'), { enable_thinking: true, thinking_budget: 16384 })
  assert.deepEqual(thinkingParams('qwen3.8-max', 'xhigh'), { enable_thinking: true, thinking_budget: 32768 })
  assert.deepEqual(thinkingParams('qwen4-max-2026', 'medium'), { enable_thinking: true, thinking_budget: 131072 })
  assert.deepEqual(thinkingParams('qwen4-max-2026', 'xhigh'), { enable_thinking: true, thinking_budget: 262144 })
})

test('resolveModel declares client-side reasoning efforts', async () => {
  const resolved = await new QwenAdapter(mockClient()).resolveModel('qwen-oauth', 'qwen3.8-max')
  assert.deepEqual(resolved.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'xhigh'])
  assert.equal(resolved.reasoning.defaultEffort, 'medium')
})

test('stream sends thinking knobs for the selected effort', async () => {
  let captured
  const restore = withFetch(async (_url, init) => {
    captured = JSON.parse(init.body)
    return sse(data({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
  })
  try {
    await collect(new QwenAdapter(mockClient()).stream(options({ reasoningEffort: 'xhigh' })))
    assert.equal(captured.enable_thinking, true)
    assert.equal(captured.thinking_budget, 32768)
    assert.equal(captured.reasoning_effort, undefined)
  } finally { restore() }
})

test('credential failures map to LlmError codes', async () => {
  const client = mockClient({
    async getAccessToken() { throw new QwenOAuthError('session_changed', { stage: 'credentials' }) },
  })
  await assert.rejects(
    collect(new QwenAdapter(client).stream(options())),
    error => error.code === 'MISSING_CREDENTIAL',
  )
  const limited = mockClient({
    async getAccessToken() { throw new QwenOAuthError('rate_limited', { status: 429, retryAfterMs: 5000 }) },
  })
  await assert.rejects(
    collect(new QwenAdapter(limited).stream(options())),
    error => error.code === 'RATE_LIMIT' && error.failure.providerRetryAfterMs === 5000,
  )
})

test('quota 402 carries the weekly-credit reset note', () => {
  const failure = classifyFailure(402, JSON.stringify({
    error: { code: 'insufficient_quota', message: 'Weekly credits exhausted.', quota: { member_type: 'plus', reset_at: 1767225600 } },
  }))
  assert.equal(failure.code, 'QUOTA')
  assert.match(failure.message, /Weekly credits \(plus\) reset at/)
})

test('parseQuota extracts the weekly-credit reset', () => {
  assert.deepEqual(parseQuota(JSON.stringify({ error: { code: 'insufficient_quota', quota: { member_type: 'plus', reset_at: 1767225600 } } })), { memberType: 'plus', resetAt: 1767225600000 })
  assert.equal(parseQuota('not json'), undefined)
  assert.equal(parseQuota('{"error":{"message":"no quota"}}'), undefined)
})

test('402 records the quota observation on the client', async () => {
  const noted = []
  const client = mockClient({ noteQuota: async quota => { noted.push(quota) } })
  const restore = withFetch(async () => new Response(JSON.stringify({
    error: { code: 'insufficient_quota', message: 'Weekly credits exhausted.', quota: { member_type: 'pro', reset_at: 1767225600 } },
  }), { status: 402 }))
  try {
    await assert.rejects(collect(new QwenAdapter(client).stream(options())), error => error.code === 'QUOTA')
    assert.deepEqual(noted, [{ memberType: 'pro', resetAt: 1767225600000 }])
  } finally { restore() }
})

test('assistant reasoning is mirrored into wire history', () => {
  const messages = wireMessages({
    model: 'qwen3.8-max',
    messages: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'thought' }, { type: 'text', text: 'answer' }] }],
  })
  assert.equal(messages[0].reasoning_content, 'thought')
  assert.equal(messages[0].reasoning, 'thought')
  const other = wireMessages({
    model: 'qwen4-max-2026',
    messages: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'thought' }, { type: 'text', text: 'answer' }] }],
  })
  assert.equal(other[0].reasoning_content, 'thought')
  assert.equal(other[0].reasoning, undefined)
})

function visionClient() {
  return mockClient({
    async models() {
      return [{ id: 'qwen3.8-max', name: 'Qwen3.8-Max', inputModalities: ['text', 'image'] }]
    },
  })
}

const imageBlock = offloaded => ({
  type: 'image',
  ...(offloaded ? { offloaded: true } : {}),
  attachment: { attachmentId: 'sha256:abcdef1234567890', mediaType: 'image/png', bytes: 4, width: 1, height: 1, name: 'shot.png' },
})

const mockStore = {
  async readImage(ref) {
    return { ref, data: Buffer.from([137, 80, 78, 71]) }
  },
}

test('vision model receives user images as data-URL parts', async () => {
  let captured
  const restore = withFetch(async (_url, init) => {
    captured = JSON.parse(init.body)
    return sse(data({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
  })
  try {
    const adapter = new QwenAdapter(visionClient(), 'qwen-oauth', 'Qwen', mockStore)
    assert.deepEqual(adapter.modalities({ inputModalities: ['text', 'image'] }), ['text', 'image'])
    await collect(adapter.stream(options({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'see' }, imageBlock(false)] }],
    })))
    const content = captured.messages[0].content
    assert.ok(Array.isArray(content))
    assert.deepEqual(content[0], { type: 'text', text: 'see' })
    assert.equal(content[1].type, 'image_url')
    assert.match(content[1].image_url.url, /^data:image\/png;base64,/)
  } finally { restore() }
})

test('offloaded and tool-result images stay textual on the vision path', async () => {
  let captured
  const restore = withFetch(async (_url, init) => {
    captured = JSON.parse(init.body)
    return sse(data({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
  })
  try {
    const adapter = new QwenAdapter(visionClient(), 'qwen-oauth', 'Qwen', mockStore)
    await collect(adapter.stream(options({
      messages: [
        { role: 'user', content: [imageBlock(true)] },
        { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'done' }, imageBlock(false)] },
      ],
    })))
    assert.match(captured.messages[0].content, /image omitted/)
    assert.equal(typeof captured.messages[1].content, 'string')
    assert.match(captured.messages[1].content, /tool result image omitted from wire: shot\.png/)
  } finally { restore() }
})

test('without attachment store the adapter stays text-only', async () => {
  const adapter = new QwenAdapter(visionClient())
  assert.deepEqual(adapter.modalities({ inputModalities: ['text', 'image'] }), ['text'])
  const resolved = await adapter.resolveModel('qwen-oauth', 'qwen3.8-max')
  assert.deepEqual(resolved.inputModalities, ['text'])
})

test('request body carries tools, stream options and attribution headers', async () => {
  let captured
  const restore = withFetch(async (url, init) => {
    captured = { url, init }
    return sse(data({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
  })
  try {
    await collect(new QwenAdapter(mockClient()).stream(options({
      tools: [{ name: 'bash', description: 'run', parameters: { type: 'object' } }],
      temperature: 0.2,
      maxTokens: 100,
    })))
    assert.equal(captured.url, 'https://api.qwen.ai/compatible-mode/v1/chat/completions')
    const body = JSON.parse(captured.init.body)
    assert.equal(body.stream, true)
    assert.deepEqual(body.stream_options, { include_usage: true })
    assert.equal(body.tool_choice, 'auto')
    assert.equal(body.tools.length, 1)
    assert.equal(body.temperature, 0.2)
    assert.equal(body.max_tokens, 100)
    assert.match(captured.init.headers['user-agent'], /dsh|harness|deepseek/i)
    assert.equal(captured.init.headers.authorization, 'Bearer token-1')
    assert.equal(captured.init.redirect, 'error')
  } finally { restore() }
})