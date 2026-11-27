import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QwenClient, QwenOAuthError, authorizeUrl, AUTH_BASE_URL, CLIENT_ID } from '../oauth.js'

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...headers },
})

function routeFetch(routes) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url)
    calls.push({ url: href, init })
    for (const [pattern, handler] of routes) {
      if (href.includes(pattern)) return handler(init, calls.filter(call => call.url.includes(pattern)).length)
    }
    throw new Error(`Unexpected fetch: ${href}`)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

const deviceResponse = {
  device_code: 'dev-1', user_code: 'USER-1',
  verification_uri: 'https://auth.qwen.ai/verify',
  verification_uri_complete: 'https://auth.qwen.ai/verify?code=USER-1',
  expires_in: 600, interval: 1,
}
const tokenResponse = {
  access_token: 'access-1', refresh_token: 'refresh-1',
  token_type: 'Bearer', expires_in: 3600, scope: 'model:invoke profile:read',
}

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'qwen-oauth-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { home, client: new QwenClient(home, 'default') }
}

test('authorizeUrl builds the CLI-compatible verification page', () => {
  const url = new URL(authorizeUrl('USER-1'))
  assert.equal(url.origin, 'https://chat.qwen.ai')
  assert.equal(url.pathname, '/authorize')
  assert.equal(url.searchParams.get('user_code'), 'USER-1')
  assert.equal(url.searchParams.get('client'), 'cli')
  assert.equal(url.searchParams.get('entry'), 'qwen_code')
  assert.equal(url.searchParams.get('paywallScene'), 'cli')
})

test('device login sends client_id and scope, persists signInAttempt', async t => {
  const { home, client } = await setup(t)
  const { calls, restore } = routeFetch([
    ['/api/oauth/device/code', () => json(deviceResponse)],
  ])
  try {
    const result = await client.startDeviceLogin()
    assert.equal(result.userCode, 'USER-1')
    assert.equal(result.verificationUrl, authorizeUrl('USER-1'))
    const form = new URLSearchParams(calls[0].init.body)
    assert.equal(form.get('client_id'), CLIENT_ID)
    assert.equal(form.get('scope'), 'model:invoke profile:read')
    assert.equal(calls[0].init.headers['content-type'], 'application/x-www-form-urlencoded')
    const stored = JSON.parse(await readFile(join(home, 'accounts', 'default', 'credentials.json'), 'utf8'))
    assert.equal(stored.baseUrl, AUTH_BASE_URL)
    assert.equal(stored.clientId, CLIENT_ID)
    assert.equal(stored.signInAttempt, result.loginId)
    assert.equal(stored.tokens, undefined)
  } finally { restore() }
})

test('polling handles authorization_pending, slow_down and success', async t => {
  const { home, client } = await setup(t)
  let polls = 0
  const { restore } = routeFetch([
    ['/api/oauth/device/code', () => json(deviceResponse)],
    ['/api/oauth/token', () => {
      polls++
      if (polls === 1) return json({ error: 'authorization_pending' }, 400)
      if (polls === 2) return json({ error: 'slow_down' }, 400)
      return json(tokenResponse)
    }],
    ['/api/oauth/userinfo', () => json({ sub: 'u1', email: 'user@example.com', member_type: 'pro' })],
  ])
  try {
    const { loginId } = await client.startDeviceLogin()
    await client.advanceLogin()
    assert.equal(client.pending.loginId, loginId)
    client.pending.lastPollAt = 0
    await client.advanceLogin()
    assert.ok(client.pending.intervalMs >= 6000)
    client.pending.lastPollAt = 0
    await client.advanceLogin()
    assert.equal(client.pending, null)
    const stored = JSON.parse(await readFile(join(home, 'accounts', 'default', 'credentials.json'), 'utf8'))
    assert.equal(stored.tokens.access_token, 'access-1')
    assert.ok(stored.tokens.expiresAt > Date.now())
    assert.equal(stored.signInAttempt, undefined)
    const status = await client.status()
    assert.deepEqual(status, { authenticated: true, email: 'user@example.com', plan: 'pro' })
  } finally { restore() }
})

test('expired device flow fails with expired_token', async t => {
  const { client } = await setup(t)
  const { restore } = routeFetch([['/api/oauth/device/code', () => json(deviceResponse)]])
  try {
    await client.startDeviceLogin()
    client.pending.expiresAt = Date.now() - 1
    await assert.rejects(client.advanceLogin(), error => error.code === 'expired_token')
    assert.equal(client.pending, null)
  } finally { restore() }
})

test('cancelLogin clears only the matching flow', async t => {
  const { client } = await setup(t)
  const { restore } = routeFetch([['/api/oauth/device/code', () => json(deviceResponse)]])
  try {
    const { loginId } = await client.startDeviceLogin()
    assert.deepEqual(await client.cancelLogin('other'), { status: 'unknown' })
    assert.deepEqual(await client.cancelLogin(loginId), { status: 'cancelled' })
    assert.equal(client.pending, null)
  } finally { restore() }
})

test('getAccessToken returns fresh token without network and refreshes near expiry', async t => {
  const { home, client } = await setup(t)
  const dir = join(home, 'accounts', 'default')
  await mkdir(dir, { recursive: true })
  const base = {
    baseUrl: AUTH_BASE_URL, clientId: CLIENT_ID, revision: 'r1',
    tokens: { access_token: 'access-1', refresh_token: 'refresh-1', token_type: 'Bearer', scope: 's', expires_in: 3600, expiresAt: Date.now() + 3600_000 },
  }
  await writeFile(join(dir, 'credentials.json'), JSON.stringify(base))
  const { calls, restore } = routeFetch([
    ['/api/oauth/token', () => json({ ...tokenResponse, access_token: 'access-2', refresh_token: 'refresh-2' })],
  ])
  try {
    assert.equal(await client.getAccessToken(), 'access-1')
    assert.equal(calls.length, 0)
    // rejected token forces refresh even far from expiry
    assert.equal(await client.getAccessToken(undefined, 'access-1'), 'access-2')
    assert.equal(calls.length, 1)
    const form = new URLSearchParams(calls[0].init.body)
    assert.equal(form.get('grant_type'), 'refresh_token')
    assert.equal(form.get('refresh_token'), 'refresh-1')
    const stored = JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8'))
    assert.equal(stored.tokens.refresh_token, 'refresh-2')
  } finally { restore() }
})

test('invalid_grant refresh strips tokens and surfaces session_changed next time', async t => {
  const { home, client } = await setup(t)
  const dir = join(home, 'accounts', 'default')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'credentials.json'), JSON.stringify({
    baseUrl: AUTH_BASE_URL, clientId: CLIENT_ID, revision: 'r1',
    tokens: { access_token: 'a', refresh_token: 'r', token_type: 'Bearer', scope: 's', expires_in: 1, expiresAt: Date.now() - 1000 },
  }))
  const { restore } = routeFetch([['/api/oauth/token', () => json({ error: 'invalid_grant' }, 400)]])
  try {
    await assert.rejects(client.getAccessToken(), error => error.code === 'invalid_grant')
    await assert.rejects(client.getAccessToken(), error => error.code === 'session_changed')
  } finally { restore() }
})

test('signed-out client reports session_changed', async t => {
  const { client } = await setup(t)
  await assert.rejects(client.getAccessToken(), error => error.code === 'session_changed')
  assert.deepEqual(await client.status(), { authenticated: false })
})

test('device cooldown refuses network calls while retryAfter is active', async t => {
  const { home, client } = await setup(t)
  const dir = join(home, 'accounts', 'default')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'credentials.json'), JSON.stringify({
    baseUrl: AUTH_BASE_URL, clientId: CLIENT_ID, retryAfter: { device: Date.now() + 60_000 },
  }))
  const { calls, restore } = routeFetch([['/api/oauth/device/code', () => json(deviceResponse)]])
  try {
    await assert.rejects(client.startDeviceLogin(), error => error.code === 'rate_limited' && error.retryAfterMs > 0)
    assert.equal(calls.length, 0)
  } finally { restore() }
})

test('models parses catalog, dedupes and retries once on 401', async t => {
  const { home, client } = await setup(t)
  const dir = join(home, 'accounts', 'default')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'credentials.json'), JSON.stringify({
    baseUrl: AUTH_BASE_URL, clientId: CLIENT_ID, revision: 'r1',
    tokens: { access_token: 'a', refresh_token: 'r', token_type: 'Bearer', scope: 's', expires_in: 3600, expiresAt: Date.now() + 3600_000 },
  }))
  let modelsCalls = 0
  const { restore } = routeFetch([
    ['/compatible-mode/v1/models', () => {
      modelsCalls++
      if (modelsCalls === 1) return json({ error: { code: 'invalid_token' } }, 401)
      return json({ data: [
        { id: 'qwen3.8-max', context_window_tokens: 262144, input_modalities: ['text', 'image'] },
        { id: 'qwen3.8-max' },
        { id: 'qwen3.8-flash' },
      ] })
    }],
    ['/api/oauth/token', () => json({ ...tokenResponse, access_token: 'a2' })],
  ])
  try {
    const models = await client.models()
    assert.deepEqual(models.map(model => model.id), ['qwen3.8-max', 'qwen3.8-flash'])
    assert.equal(models[0].contextWindow, 262144)
    assert.equal(modelsCalls, 2)
  } finally { restore() }
})

test('logout removes credentials and revokes the refresh token', async t => {
  const { home, client } = await setup(t)
  const dir = join(home, 'accounts', 'default')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'credentials.json'), JSON.stringify({
    baseUrl: AUTH_BASE_URL, clientId: CLIENT_ID, revision: 'r1',
    tokens: { access_token: 'a', refresh_token: 'r', token_type: 'Bearer', scope: 's', expires_in: 3600, expiresAt: Date.now() + 3600_000 },
  }))
  const { calls, restore } = routeFetch([['/api/oauth/revoke', () => json({})]])
  try {
    await client.logout()
    const form = new URLSearchParams(calls[0].init.body)
    assert.equal(form.get('token'), 'r')
    assert.equal(form.get('token_type_hint'), 'refresh_token')
    await assert.rejects(readFile(join(dir, 'credentials.json')), error => error.code === 'ENOENT')
  } finally { restore() }
})

test('lock serializes concurrent refreshes', async t => {
  const { home, client } = await setup(t)
  const dir = join(home, 'accounts', 'default')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'credentials.json'), JSON.stringify({
    baseUrl: AUTH_BASE_URL, clientId: CLIENT_ID, revision: 'r1',
    tokens: { access_token: 'a', refresh_token: 'r', token_type: 'Bearer', scope: 's', expires_in: 1, expiresAt: Date.now() - 1000 },
  }))
  let refreshes = 0
  const { restore } = routeFetch([
    ['/api/oauth/token', async () => {
      refreshes++
      await new Promise(resolve => setTimeout(resolve, 30))
      return json({ ...tokenResponse, access_token: `a${refreshes}`, refresh_token: `r${refreshes}` })
    }],
  ])
  try {
    const [first, second] = await Promise.all([client.getAccessToken(), client.getAccessToken()])
    assert.equal(first, second)
    assert.equal(refreshes, 1)
  } finally { restore() }
})

test('status caches userinfo across polls and logout clears it', async t => {
  const { home, client } = await setup(t)
  const dir = join(home, 'accounts', 'default')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'credentials.json'), JSON.stringify({
    baseUrl: AUTH_BASE_URL, clientId: CLIENT_ID, revision: 'r1',
    tokens: { access_token: 'a', refresh_token: 'r', token_type: 'Bearer', scope: 's', expires_in: 3600, expiresAt: Date.now() + 3600_000 },
  }))
  let userinfoCalls = 0
  const { restore } = routeFetch([
    ['/api/oauth/userinfo', () => { userinfoCalls++; return json({ sub: 'u1', email: 'u@example.com', member_type: 'pro' }) }],
    ['/api/oauth/revoke', () => json({})],
  ])
  try {
    assert.equal((await client.status()).plan, 'pro')
    assert.equal((await client.status()).email, 'u@example.com')
    assert.equal(userinfoCalls, 1)
    await client.logout()
    assert.deepEqual(await client.status(), { authenticated: false })
  } finally { restore() }
})

test('quota observation roundtrips through quota.json', async t => {
  const { home, client } = await setup(t)
  assert.equal(await client.readQuota(), null)
  await client.noteQuota({ memberType: 'pro', resetAt: 1767225600000 })
  const quota = await client.readQuota()
  assert.equal(quota.memberType, 'pro')
  assert.equal(quota.resetAt, 1767225600000)
  assert.ok(quota.observedAt > 0)
  await client.noteQuota({ resetAt: NaN })
  assert.equal((await client.readQuota()).resetAt, 1767225600000)
  assert.ok(home.length > 0)
})

test('QwenOAuthError carries structured facts', () => {
  const error = new QwenOAuthError('rate_limited', { status: 429, retryAfterMs: 1000, stage: 'device' })
  assert.equal(error.code, 'rate_limited')
  assert.equal(error.status, 429)
  assert.equal(error.retryAfterMs, 1000)
  assert.match(error.message, /rate_limited/)
})