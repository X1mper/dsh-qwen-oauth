import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'

const packages = process.env.DSH_PACKAGES ?? new URL('../node_modules/', import.meta.url).pathname
const require = createRequire(join(packages, '_qwen-integration.cjs'))
const load = id => import(pathToFileURL(require.resolve(id)))
const { Context } = await load('@deepseek-ai/cordis')
const Runtime = await import('../runtime.js')
const Provider = await import('../index.js')
const Account = await import('../account.js')

function mockLlm() {
  const registrations = []
  return {
    registrations,
    registerAdapter(providers, adapter) {
      const entry = { providers: [...providers], adapter, disposed: false }
      registrations.push(entry)
      const dispose = () => { entry.disposed = true }
      dispose.replace = next => { entry.providers = [...next] }
      return dispose
    },
  }
}

function request(method, url) {
  const stream = Readable.from([])
  stream.method = method
  stream.url = url
  stream.headers = {}
  stream.socket = { remoteAddress: '127.0.0.1' }
  return stream
}

function capture() {
  return {
    statusCode: 0, body: '',
    writeHead(status) { this.statusCode = status },
    end(text) { this.body = text ?? '' },
  }
}

test('bundle entries wire runtime, adapter routes and the HTTP bridge', async t => {
  const home = await mkdtemp(join(tmpdir(), 'qwen-integration-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const ctx = new Context()
  const llm = mockLlm()
  const routes = []
  ctx.provide('llm', llm)
  ctx.provide('webServer', { register: route => { routes.push(route); return () => {} } })
  ctx.provide('connection', { requestRejection: () => undefined })

  const forks = []
  forks.push(ctx.plugin(Runtime.default ?? Runtime, { home }))
  await forks[0].await()
  forks.push(ctx.plugin(Provider.default ?? Provider))
  await forks[1].await()
  forks.push(ctx.plugin(Account.default ?? Account))
  await forks[2].await()
  t.after(() => { for (const fork of forks) fork.dispose?.() })

  assert.equal(llm.registrations.length, 1)
  assert.deepEqual(llm.registrations[0].providers, ['qwen-oauth'])
  assert.equal(llm.registrations[0].adapter.providerInfo('qwen-oauth').name, 'Qwen · Default')

  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/api/qwen-oauth')

  const res = capture()
  await routes[0].handler(request('GET', '/api/qwen-oauth'), res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body), { authenticated: false, models: [] })

  // Named account adds an independent adapter route without touching the default.
  await ctx.qwenRuntime.accounts.add('Рабочий')
  assert.equal(llm.registrations.length, 2)
  assert.deepEqual(llm.registrations[1].providers, ['qwen-oauth-rabochiy'])
  assert.deepEqual(llm.registrations[0].providers, ['qwen-oauth'])
  assert.equal(llm.registrations[0].disposed, false)

  // Rename keeps the old route as an alias on the same registration.
  const added = ctx.qwenRuntime.accounts.list().find(account => account.id !== 'default')
  await ctx.qwenRuntime.accounts.rename(added.id, 'Личный')
  assert.deepEqual(llm.registrations[1].providers, ['qwen-oauth-lichnyy', 'qwen-oauth-rabochiy'])
})