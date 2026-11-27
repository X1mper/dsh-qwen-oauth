import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createAccountHandler } from '../account.js'

function mockRuntime(overrides = {}) {
  const accounts = [{ id: 'default', name: 'Default', provider: 'qwen-oauth', aliases: [] }]
  const client = {
    async status() { return { authenticated: false } },
    async models() { return [{ id: 'qwen3.8-max', name: 'qwen3.8-max' }] },
    async startDeviceLogin() {
      return { loginId: 'login-1', userCode: 'USER-1', verificationUrl: 'https://chat.qwen.ai/authorize?user_code=USER-1' }
    },
    async cancelLogin() { return { status: 'cancelled' } },
    async logout() {},
    ...overrides.client,
  }
  return {
    accounts: {
      list: () => accounts,
      async add(name) { const entry = { id: 'new', name, provider: 'qwen-oauth-x', aliases: [] }; accounts.push(entry); return entry },
      async rename(id, name) { return { id, name, provider: 'qwen-oauth-x', aliases: [] } },
      get(id) { if (id !== 'default' && id !== 'new') throw new Error(`Unknown Qwen account "${id}"`); return accounts[0] },
    },
    clientFor: () => client,
    ...overrides,
  }
}

function request(method, url, body) {
  const stream = Readable.from(body === undefined ? [] : [JSON.stringify(body)])
  stream.method = method
  stream.url = url
  stream.headers = {}
  stream.socket = { remoteAddress: '127.0.0.1' }
  return stream
}

function capture() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers },
    end(text) { this.body = text ?? '' },
  }
  return res
}

const allow = () => undefined
const deny = () => 401

test('gate rejection short-circuits with 401', async () => {
  const handler = createAccountHandler(mockRuntime(), deny)
  const res = capture()
  await handler(request('GET', '/api/qwen-oauth/accounts'), res)
  assert.equal(res.statusCode, 401)
})

test('accounts list and create', async () => {
  const handler = createAccountHandler(mockRuntime(), allow)
  const list = capture()
  await handler(request('GET', '/api/qwen-oauth/accounts'), list)
  assert.equal(list.statusCode, 200)
  assert.deepEqual(JSON.parse(list.body).accounts.map(account => account.id), ['default'])
  const created = capture()
  await handler(request('POST', '/api/qwen-oauth/accounts', { name: 'Work' }), created)
  assert.equal(created.statusCode, 200)
  assert.equal(JSON.parse(created.body).account.name, 'Work')
})

test('invalid account name is a 400', async () => {
  const handler = createAccountHandler(mockRuntime(), allow)
  const res = capture()
  await handler(request('POST', '/api/qwen-oauth/accounts', { name: '   ' }), res)
  assert.equal(res.statusCode, 400)
})

test('default status routes work without account segment', async () => {
  const handler = createAccountHandler(mockRuntime(), allow)
  const res = capture()
  await handler(request('GET', '/api/qwen-oauth'), res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body), { authenticated: false, models: [] })
})

test('authenticated status includes the model catalog', async () => {
  const handler = createAccountHandler(mockRuntime({
    client: { async status() { return { authenticated: true, email: 'u@example.com', plan: 'pro' } } },
  }), allow)
  const res = capture()
  await handler(request('GET', '/api/qwen-oauth/accounts/default'), res)
  const body = JSON.parse(res.body)
  assert.equal(body.authenticated, true)
  assert.equal(body.plan, 'pro')
  assert.deepEqual(body.models, [{ id: 'qwen3.8-max', name: 'qwen3.8-max' }])
})

test('device login returns an https verification URL', async () => {
  const handler = createAccountHandler(mockRuntime(), allow)
  const res = capture()
  await handler(request('POST', '/api/qwen-oauth/accounts/default/login/device'), res)
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.userCode, 'USER-1')
  assert.match(body.verificationUrl, /^https:\/\/chat\.qwen\.ai\//)
})

test('unsafe verification URL is rejected', async () => {
  const handler = createAccountHandler(mockRuntime({
    client: { async startDeviceLogin() { return { loginId: 'l', userCode: 'U', verificationUrl: 'http://evil.example/' } } },
  }), allow)
  const res = capture()
  await handler(request('POST', '/api/qwen-oauth/accounts/default/login/device'), res)
  assert.equal(res.statusCode, 500)
})

test('cancel validates loginId and logout responds ok', async () => {
  const handler = createAccountHandler(mockRuntime(), allow)
  const bad = capture()
  await handler(request('POST', '/api/qwen-oauth/accounts/default/login/cancel', { loginId: 42 }), bad)
  assert.equal(bad.statusCode, 400)
  const ok = capture()
  await handler(request('POST', '/api/qwen-oauth/accounts/default/login/cancel', { loginId: 'login-1' }), ok)
  assert.deepEqual(JSON.parse(ok.body), { status: 'cancelled' })
  const out = capture()
  await handler(request('POST', '/api/qwen-oauth/accounts/default/logout'), out)
  assert.deepEqual(JSON.parse(out.body), { ok: true })
})

test('oversized body is refused', async () => {
  const handler = createAccountHandler(mockRuntime(), allow)
  const res = capture()
  await handler(request('POST', '/api/qwen-oauth/accounts', { name: 'x'.repeat(5000) }), res)
  assert.equal(res.statusCode, 400)
})

test('unknown route is 404', async () => {
  const handler = createAccountHandler(mockRuntime(), allow)
  const missing = capture()
  await handler(request('GET', '/api/qwen-oauth/nope'), missing)
  assert.equal(missing.statusCode, 404)
})

test('limits report unauthenticated state without quota', async () => {
  const handler = createAccountHandler(mockRuntime(), allow)
  const res = capture()
  await handler(request('GET', '/api/qwen-oauth/accounts/default/limits'), res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body), { authenticated: false, plan: null, quota: null })
})

test('limits report plan and the last observed quota', async () => {
  const handler = createAccountHandler(mockRuntime({
    client: {
      async status() { return { authenticated: true, email: 'u@example.com', plan: 'pro' } },
      async readQuota() { return { memberType: 'pro', resetAt: 1767225600000, observedAt: 1767000000000 } },
    },
  }), allow)
  const res = capture()
  await handler(request('GET', '/api/qwen-oauth/accounts/default/limits'), res)
  const body = JSON.parse(res.body)
  assert.equal(body.authenticated, true)
  assert.equal(body.plan, 'pro')
  assert.equal(body.quota.resetAt, 1767225600000)
})