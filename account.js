import './runtime.js'

const PATH = '/api/qwen-oauth'

function json(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

async function readBody(req, limit = 4096) {
  let data = ''
  for await (const chunk of req) {
    data += String(chunk)
    if (Buffer.byteLength(data) > limit) throw new Error('Request too large')
  }
  return data ? JSON.parse(data) : {}
}

function safeHttpsUrl(raw) {
  if (typeof raw !== 'string' || !raw) throw new Error('Invalid verification URL')
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Unsafe verification URL')
  return url.href
}

function accountName(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 80) throw new Error('Invalid account name')
  return value.trim()
}

export function createAccountHandler(runtime, gate) {
  return async function handle(req, res) {
    const rejection = gate(req)
    if (rejection !== undefined) {
      return json(res, rejection, { error: 'Qwen account controls require an authenticated, trusted Harness UI.' })
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    const method = req.method ?? 'GET'
    try {
      if (method === 'GET' && path === `${PATH}/accounts`) {
        return json(res, 200, { accounts: runtime.accounts.list() })
      }
      if (method === 'POST' && path === `${PATH}/accounts`) {
        const body = await readBody(req)
        const account = await runtime.accounts.add(accountName(body.name))
        return json(res, 200, { account })
      }
      const match = path.startsWith(`${PATH}/accounts/`)
        ? /^\/api\/qwen-oauth\/accounts\/([^/]+)(\/.*)?$/.exec(path)
        : null
      const id = match ? decodeURIComponent(match[1]) : 'default'
      const tail = match ? (match[2] ?? '') : path.slice(PATH.length)
      if (match && method === 'PATCH' && tail === '') {
        const body = await readBody(req)
        const account = await runtime.accounts.rename(id, accountName(body.name))
        return json(res, 200, { account })
      }
      const client = runtime.clientFor(id)
      if (method === 'GET' && tail === '') {
        const status = await client.status()
        if (!status.authenticated) return json(res, 200, { authenticated: false, models: [] })
        let models = []
        try {
          models = (await client.models()).map(model => ({ id: model.id, name: model.name ?? model.id }))
        } catch { /* status stays usable without the catalog */ }
        return json(res, 200, { ...status, models })
      }
      if (method === 'POST' && tail === '/login/device') {
        const result = await client.startDeviceLogin()
        return json(res, 200, {
          loginId: result.loginId,
          userCode: result.userCode,
          verificationUrl: safeHttpsUrl(result.verificationUrl),
        })
      }
      if (method === 'POST' && tail === '/login/cancel') {
        const body = await readBody(req)
        if (typeof body.loginId !== 'string' || !body.loginId || body.loginId.length > 512) {
          return json(res, 400, { error: 'Invalid login ID.' })
        }
        const result = await client.cancelLogin(body.loginId)
        return json(res, 200, { status: result.status })
      }
      if (method === 'POST' && tail === '/logout') {
        await client.logout()
        return json(res, 200, { ok: true })
      }
      if (method === 'GET' && tail === '/limits') {
        const status = await client.status()
        if (!status.authenticated) return json(res, 200, { authenticated: false, plan: null, quota: null })
        const quota = await client.readQuota()
        return json(res, 200, { authenticated: true, plan: status.plan ?? null, quota })
      }
      return json(res, 404, { error: 'Not found' })
    } catch (error) {
      if (error instanceof Error && /Invalid account name|Unknown Qwen account|Request too large/.test(error.message)) {
        return json(res, 400, { error: error.message })
      }
      // Provider internals and credentials never reach the browser.
      return json(res, 500, { error: 'Qwen account operation failed.' })
    }
  }
}

export const name = 'qwen-account'
export const inject = ['qwenRuntime', 'webServer', 'connection']

export function apply(ctx) {
  // WebRoute is raw HTTP: reuse the Harness Connection authentication/CSRF fence.
  const connection = ctx.get('connection')
  const gate = req => connection.requestRejection(req)
  const handler = createAccountHandler(ctx.qwenRuntime, gate)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PATH,
    handler,
  }), 'qwen-account.route')
}

export default { name, inject, apply }