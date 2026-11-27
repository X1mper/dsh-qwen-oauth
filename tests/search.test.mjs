import test from 'node:test'
import assert from 'node:assert/strict'
import { QwenWebSearchProvider, parseSearchText, WEB_SEARCH_URL } from '../search.js'
import { QwenOAuthError } from '../oauth.js'

const ANSWER = 'Qwen is a large language model.\n\nhttps://example.com/a\nhttps://example.com/b\nSome closing text.'

function mcpResponse(id, result, { status = 200, sessionId, sse = false, error } = {}) {
  const payload = error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result }
  const headers = { 'content-type': sse ? 'text/event-stream' : 'application/json' }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const body = sse ? `event: message\ndata: ${JSON.stringify(payload)}\n\n` : JSON.stringify(payload)
  return new Response(body, { status, headers })
}

function mockMcp({ tools = ['web_search'], text = ANSWER, isError = false, failFirstCall401 = false, sse = false } = {}) {
  const calls = []
  let callAttempts = 0
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), WEB_SEARCH_URL)
    const body = JSON.parse(init.body)
    calls.push({ method: body.method, headers: init.headers, body })
    if (body.method === 'initialize') return mcpResponse(body.id, { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'qwen-web-search', version: '1' } }, { sessionId: 'sess-1', sse })
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (body.method === 'tools/list') return mcpResponse(body.id, { tools: tools.map(name => ({ name })) }, { sse })
    if (body.method === 'tools/call') {
      callAttempts++
      if (failFirstCall401 && callAttempts === 1) return new Response('{"error":"expired"}', { status: 401 })
      return mcpResponse(body.id, { content: [{ type: 'text', text }], isError }, { sse })
    }
    throw new Error(`Unexpected MCP method: ${body.method}`)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

function mockClient(tokens = ['tok-1']) {
  const seen = []
  let index = 0
  return {
    seen,
    async getAccessToken(_signal, rejected) {
      seen.push(rejected)
      if (tokens.length === 0) throw new QwenOAuthError('session_changed', { stage: 'credentials' })
      if (rejected !== undefined && index < tokens.length - 1) index++
      return tokens[index]
    },
  }
}

test('parseSearchText extracts bare URL lines, dedupes and bounds', () => {
  const result = parseSearchText('answer\nhttps://example.com/a\nnot a url https://x.y\nhttps://example.com/a\nhttps://example.com/b', 1)
  assert.deepEqual(result.sources, [{ url: 'https://example.com/a' }])
  assert.equal(result.truncated, true)
  assert.match(result.content, /^answer/)
  const unbounded = parseSearchText('https://example.com/a\nhttps://example.com/b')
  assert.equal(unbounded.sources.length, 2)
  assert.equal(unbounded.truncated, false)
})

test('search runs initialize, tools/list and tools/call with session and bearer', async () => {
  const { calls, restore } = mockMcp()
  try {
    const client = mockClient()
    const provider = new QwenWebSearchProvider(() => client)
    assert.equal(provider.id, 'qwen-oauth')
    assert.equal(provider.available(), true)
    const result = await provider.search({ query: 'what is qwen', maxResults: 8 })
    assert.deepEqual(calls.map(call => call.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/call'])
    assert.equal(calls[0].headers.authorization, 'Bearer tok-1')
    assert.equal(calls[2].headers['mcp-session-id'], 'sess-1')
    assert.deepEqual(calls[3].body.params, { name: 'web_search', arguments: { query: 'what is qwen' } })
    assert.deepEqual(result.sources, [{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }])
    assert.equal(result.truncated, false)
    assert.match(result.content, /large language model/)
  } finally { restore() }
})

test('search parses SSE replies', async () => {
  const { restore } = mockMcp({ sse: true })
  try {
    const result = await new QwenWebSearchProvider(() => mockClient()).search({ query: 'q' })
    assert.equal(result.sources.length, 2)
  } finally { restore() }
})

test('401 on tools/call refreshes the token once and retries', async () => {
  const { calls, restore } = mockMcp({ failFirstCall401: true })
  try {
    const client = mockClient(['stale', 'fresh'])
    const result = await new QwenWebSearchProvider(() => client).search({ query: 'q' })
    assert.equal(result.sources.length, 2)
    assert.deepEqual(client.seen, [undefined, undefined, undefined, undefined, 'stale'])
    const toolCalls = calls.filter(call => call.method === 'tools/call')
    assert.equal(toolCalls.length, 2)
    assert.equal(toolCalls[1].headers.authorization, 'Bearer fresh')
  } finally { restore() }
})

test('missing credentials surface WEB_PROVIDER_CREDENTIAL_MISSING', async () => {
  const { restore } = mockMcp()
  try {
    await assert.rejects(
      new QwenWebSearchProvider(() => mockClient([])).search({ query: 'q' }),
      error => error.code === 'WEB_PROVIDER_CREDENTIAL_MISSING',
    )
  } finally { restore() }
})

test('query validation rejects empty, oversized and bad limits', async () => {
  const provider = new QwenWebSearchProvider(() => mockClient())
  await assert.rejects(provider.search({ query: '   ' }), error => error.code === 'WEB_INVALID_REQUEST')
  await assert.rejects(provider.search({ query: 'x'.repeat(501) }), error => error.code === 'WEB_INVALID_REQUEST')
  await assert.rejects(provider.search({ query: 'q', maxResults: 0 }), error => error.code === 'WEB_INVALID_REQUEST')
})

test('isError result fails with WEB_PROVIDER_FAILED', async () => {
  const { restore } = mockMcp({ text: 'quota exhausted', isError: true })
  try {
    await assert.rejects(
      new QwenWebSearchProvider(() => mockClient()).search({ query: 'q' }),
      error => error.code === 'WEB_PROVIDER_FAILED' && /quota exhausted/.test(error.message),
    )
  } finally { restore() }
})

test('backend without web_search tool is a protocol error', async () => {
  const { restore } = mockMcp({ tools: ['other'] })
  try {
    await assert.rejects(
      new QwenWebSearchProvider(() => mockClient()).search({ query: 'q' }),
      error => error.code === 'WEB_PROVIDER_PROTOCOL_ERROR',
    )
  } finally { restore() }
})

test('maxResults bounds the returned sources', async () => {
  const { restore } = mockMcp()
  try {
    const result = await new QwenWebSearchProvider(() => mockClient()).search({ query: 'q', maxResults: 1 })
    assert.deepEqual(result.sources, [{ url: 'https://example.com/a' }])
    assert.equal(result.truncated, true)
  } finally { restore() }
})

test('component registers the provider on ctx.web', async () => {
  const Search = await import('../search.js')
  const registered = []
  const ctx = {
    get: () => undefined,
    qwenRuntime: {
      accounts: { resolveProvider: () => 'default' },
      clientFor: () => mockClient(),
    },
    web: { registerSearchProvider: provider => { registered.push(provider); return () => {} } },
    effect: fn => { fn() },
  }
  Search.apply(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, 'qwen-oauth')
})