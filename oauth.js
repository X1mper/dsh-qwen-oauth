import { randomUUID, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile, chmod } from 'node:fs/promises'
import { join } from 'node:path'

// Protocol constants extracted from Qwen Code CLI 0.28.6 (subscription path).
// Version-pinned compromise: documented in README, covered by contract tests.
export const AUTH_BASE_URL = 'https://auth.qwen.ai'
export const CLIENT_ID = 'qwen-code-cli'
export const DEVICE_SCOPE = 'model:invoke profile:read'
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
export const WEB_ORIGIN = 'https://chat.qwen.ai'
export const MODELS_URL = 'https://api.qwen.ai/compatible-mode/v1/models'
const REFRESH_BUFFER_MS = 30_000
const REQUEST_TIMEOUT_MS = 30_000
const LOCK_STALE_MS = 60_000
const LOCK_WAIT_MS = 35_000

export class QwenOAuthError extends Error {
  constructor(code, { status, description, retryAfterMs, stage } = {}) {
    super(description ? `${code}: ${description}` : code)
    this.name = 'QwenOAuthError'
    this.code = code
    this.status = status
    this.description = description
    this.retryAfterMs = retryAfterMs
    this.stage = stage
  }
}

export function authorizeUrl(userCode) {
  const url = new URL('/authorize', WEB_ORIGIN)
  url.searchParams.set('user_code', userCode)
  url.searchParams.set('client', 'cli')
  url.searchParams.set('entry', 'qwen_code')
  url.searchParams.set('paywallScene', 'cli')
  return url.href
}

function retryAfterMs(response) {
  const raw = response.headers.get('retry-after')
  if (raw === null) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(raw)
  if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  return undefined
}

/** AbortSignal.timeout keeps the event loop alive; an unref'd timer does not. */
function requestSignal(signal, ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  timer.unref()
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    timedOut: () => controller.signal.aborted,
    done: () => clearTimeout(timer),
  }
}

async function oauthRequest(path, { form, token, signal, method } = {}) {
  const headers = { accept: 'application/json' }
  let body
  if (form !== undefined) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    body = new URLSearchParams(form).toString()
  }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  const timeout = requestSignal(signal, REQUEST_TIMEOUT_MS)
  let response
  try {
    response = await fetch(`${AUTH_BASE_URL}${path}`, {
      method: method ?? (form !== undefined ? 'POST' : 'GET'),
      headers,
      body,
      redirect: 'error',
      signal: timeout.signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new QwenOAuthError(timeout.timedOut() ? 'request_timeout' : 'network_error', { stage: 'request' })
  } finally {
    timeout.done()
  }
  if (!response.ok) {
    let code = 'invalid_response'
    let description
    try {
      const parsed = await response.json()
      if (typeof parsed?.error === 'string') code = parsed.error
      if (typeof parsed?.error_description === 'string') description = parsed.error_description
    } catch { /* non-JSON error body */ }
    throw new QwenOAuthError(code, { status: response.status, description, retryAfterMs: retryAfterMs(response) })
  }
  return response.json()
}

function validTokens(tokens) {
  return tokens !== null && typeof tokens === 'object'
    && typeof tokens.access_token === 'string' && tokens.access_token.length > 0
    && typeof tokens.refresh_token === 'string' && tokens.refresh_token.length > 0
    && Number.isFinite(tokens.expiresAt)
}

/** Per-account credential owner. Storage schema mirrors the CLI subscription file,
 * but lives in the plugin home so named accounts never share or fight over ~/.qwen. */
export class QwenClient {
  constructor(home, accountId = 'default') {
    this.dir = join(home, 'accounts', accountId)
    this.file = join(this.dir, 'credentials.json')
    this.lockPath = `${this.file}.lock`
    this.pending = null
    this.refreshInFlight = null
    this.modelsCache = null
    this.modelsCachedAt = 0
    this.userinfoCache = null
    this.userinfoCachedAt = 0
    this.disposed = false
  }

  dispose() {
    this.disposed = true
    this.pending = null
  }

  async read() {
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      return parsed !== null && typeof parsed === 'object' ? parsed : null
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw new QwenOAuthError('credentials_error', { stage: 'credentials', description: 'Unreadable Qwen credentials file.' })
    }
  }

  async write(creds) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const temp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(temp, JSON.stringify(creds), { mode: 0o600 })
    await chmod(temp, 0o600)
    await rename(temp, this.file)
  }

  /** mkdir-based mutual exclusion with stale recovery; single-host compromise,
   * documented in README (the CLI uses proper-lockfile). */
  async locked(fn) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const deadline = Date.now() + LOCK_WAIT_MS
    while (true) {
      try {
        await mkdir(this.lockPath)
        break
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        let stale = false
        try {
          const info = await stat(this.lockPath)
          stale = Date.now() - info.mtimeMs > LOCK_STALE_MS
        } catch { stale = true }
        if (stale) {
          await rm(this.lockPath, { recursive: true, force: true }).catch(() => {})
          continue
        }
        if (Date.now() > deadline) throw new QwenOAuthError('credentials_error', { stage: 'credentials', description: 'Qwen credentials lock is busy.' })
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    try {
      return await fn()
    } finally {
      await rm(this.lockPath, { recursive: true, force: true }).catch(() => {})
    }
  }

  matches(creds) {
    return creds !== null && creds.baseUrl === AUTH_BASE_URL && creds.clientId === CLIENT_ID
  }

  async cooldown(creds, stage) {
    const until = creds?.retryAfter?.[stage]
    if (typeof until === 'number' && until > Date.now()) {
      throw new QwenOAuthError('rate_limited', { status: 429, retryAfterMs: until - Date.now(), stage })
    }
  }

  async noteCooldown(stage, error) {
    if (error instanceof QwenOAuthError && error.status === 429 && error.retryAfterMs !== undefined) {
      await this.locked(async () => {
        const creds = await this.read() ?? { baseUrl: AUTH_BASE_URL, clientId: CLIENT_ID }
        creds.retryAfter = { ...creds.retryAfter, [stage]: Date.now() + error.retryAfterMs }
        await this.write(creds)
      }).catch(() => {})
    }
  }

  async startDeviceLogin() {
    const creds = await this.read()
    await this.cooldown(creds, 'device')
    let device
    try {
      device = await oauthRequest('/api/oauth/device/code', {
        form: { client_id: CLIENT_ID, scope: DEVICE_SCOPE },
      })
    } catch (error) {
      await this.noteCooldown('device', error)
      throw error
    }
    if (typeof device?.device_code !== 'string' || typeof device?.user_code !== 'string'
      || !Number.isFinite(device?.expires_in) || !Number.isFinite(device?.interval)) {
      throw new QwenOAuthError('invalid_response', { stage: 'device', description: 'Malformed device code response.' })
    }
    const signInAttempt = randomUUID()
    await this.locked(async () => {
      const current = await this.read() ?? {}
      await this.write({
        ...current,
        baseUrl: AUTH_BASE_URL,
        clientId: CLIENT_ID,
        revision: signInAttempt,
        signInAttempt,
      })
    })
    this.pending = {
      loginId: signInAttempt,
      deviceCode: device.device_code,
      userCode: device.user_code,
      intervalMs: Math.max(1, device.interval) * 1000,
      expiresAt: Date.now() + device.expires_in * 1000,
      lastPollAt: 0,
    }
    return {
      loginId: signInAttempt,
      userCode: device.user_code,
      verificationUrl: authorizeUrl(device.user_code),
    }
  }

  async cancelLogin(loginId) {
    if (this.pending?.loginId === loginId) {
      this.pending = null
      return { status: 'cancelled' }
    }
    return { status: 'unknown' }
  }

  /** One polling step per call; the settings UI drives the cadence. */
  async advanceLogin() {
    const pending = this.pending
    if (pending === null) return
    if (Date.now() > pending.expiresAt) {
      this.pending = null
      throw new QwenOAuthError('expired_token', { stage: 'exchange', description: 'Device login expired. Start sign-in again.' })
    }
    if (Date.now() - pending.lastPollAt < pending.intervalMs) return
    pending.lastPollAt = Date.now()
    let tokens
    try {
      tokens = await oauthRequest('/api/oauth/token', {
        form: { grant_type: DEVICE_GRANT, client_id: CLIENT_ID, device_code: pending.deviceCode },
      })
    } catch (error) {
      if (error instanceof QwenOAuthError && error.status === 400 && error.code === 'authorization_pending') return
      if (error instanceof QwenOAuthError && error.status === 400 && error.code === 'slow_down') {
        pending.intervalMs += 5000
        return
      }
      if (error instanceof QwenOAuthError && (error.status === 429 || (error.status ?? 0) >= 500 || error.code === 'network_error' || error.code === 'request_timeout')) {
        pending.intervalMs = Math.max(pending.intervalMs, Math.min(pending.intervalMs * 2, 60_000), error.retryAfterMs ?? 0)
        return
      }
      this.pending = null
      throw error
    }
    if (typeof tokens?.access_token !== 'string' || typeof tokens?.refresh_token !== 'string'
      || tokens?.token_type !== 'Bearer' || !Number.isFinite(tokens?.expires_in) || tokens.expires_in <= 0) {
      this.pending = null
      throw new QwenOAuthError('invalid_response', { stage: 'exchange', description: 'Malformed token response.' })
    }
    const attempt = pending.loginId
    await this.locked(async () => {
      const current = await this.read()
      if (current?.signInAttempt !== attempt) {
        this.pending = null
        throw new QwenOAuthError('session_changed', { stage: 'exchange' })
      }
      const { signInAttempt: _attempt, ...rest } = current
      await this.write({
        ...rest,
        revision: attempt,
        tokens: {
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token,
          token_type: 'Bearer',
          scope: typeof tokens.scope === 'string' ? tokens.scope : DEVICE_SCOPE,
          expires_in: tokens.expires_in,
          expiresAt: Date.now() + tokens.expires_in * 1000,
        },
      })
    })
    this.pending = null
  }

  async userinfo(signal) {
    const token = await this.getAccessToken(signal)
    const creds = await this.read()
    await this.cooldown(creds, 'userinfo')
    try {
      return await oauthRequest('/api/oauth/userinfo', { token, signal })
    } catch (error) {
      await this.noteCooldown('userinfo', error)
      throw error
    }
  }

  /** Userinfo changes rarely; polling UIs must not hammer the endpoint. */
  async cachedUserinfo(signal) {
    if (this.userinfoCache !== null && Date.now() - this.userinfoCachedAt < 60_000) return this.userinfoCache
    const info = await this.userinfo(signal)
    this.userinfoCache = info
    this.userinfoCachedAt = Date.now()
    return info
  }

  async status() {
    if (this.pending !== null) await this.advanceLogin()
    const creds = await this.read()
    if (!this.matches(creds) || !validTokens(creds?.tokens)) return { authenticated: false }
    let email = null
    let plan = null
    try {
      const info = await this.cachedUserinfo()
      email = typeof info?.email === 'string' ? info.email : null
      plan = typeof info?.member_type === 'string' ? info.member_type.toLowerCase() : null
    } catch { /* status stays usable without userinfo */ }
    return { authenticated: true, email, plan }
  }

  async logout() {
    this.pending = null
    const creds = await this.read().catch(() => null)
    await rm(this.file, { force: true }).catch(() => {})
    this.modelsCache = null
    this.userinfoCache = null
    if (validTokens(creds?.tokens)) {
      await oauthRequest('/api/oauth/revoke', {
        form: { client_id: CLIENT_ID, token: creds.tokens.refresh_token, token_type_hint: 'refresh_token' },
      }).catch(() => {})
    }
  }

  /** Runs under the credentials lock already held by getAccessToken. */
  async refreshLocked(creds, signal) {
    await this.cooldown(creds, 'refresh')
    let tokens
    try {
      tokens = await oauthRequest('/api/oauth/token', {
        form: { grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: creds.tokens.refresh_token },
        signal,
      })
    } catch (error) {
      if (error instanceof QwenOAuthError && error.status === 429 && error.retryAfterMs !== undefined) {
        await this.write({
          ...creds,
          retryAfter: { ...creds.retryAfter, refresh: Date.now() + error.retryAfterMs },
        }).catch(() => {})
      }
      if (error instanceof QwenOAuthError && error.code === 'invalid_grant') {
        const current = await this.read()
        if (current?.tokens?.refresh_token === creds.tokens.refresh_token) {
          if (current.signInAttempt) {
            const { tokens: _tokens, models: _models, modelMetadata: _meta, ...rest } = current
            await this.write(rest).catch(() => {})
          } else {
            await rm(this.file, { force: true }).catch(() => {})
          }
        }
      }
      throw error
    }
    if (typeof tokens?.access_token !== 'string' || typeof tokens?.refresh_token !== 'string'
      || !Number.isFinite(tokens?.expires_in) || tokens.expires_in <= 0) {
      throw new QwenOAuthError('invalid_response', { stage: 'refresh', description: 'Malformed refresh response.' })
    }
    const current = await this.read()
    if (current?.tokens?.refresh_token !== creds.tokens.refresh_token) {
      if (validTokens(current?.tokens)) return current.tokens.access_token
      throw new QwenOAuthError('session_changed', { stage: 'refresh' })
    }
    const next = {
      ...current,
      tokens: {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        token_type: 'Bearer',
        scope: typeof tokens.scope === 'string' ? tokens.scope : current.tokens.scope,
        expires_in: tokens.expires_in,
        expiresAt: Date.now() + tokens.expires_in * 1000,
      },
    }
    await this.write(next)
    return next.tokens.access_token
  }

  async getAccessToken(signal, rejectedToken) {
    if (this.refreshInFlight !== null) return this.refreshInFlight
    const run = this.locked(async () => {
      const creds = await this.read()
      if (!this.matches(creds) || !validTokens(creds?.tokens)) {
        throw new QwenOAuthError('session_changed', { stage: 'credentials' })
      }
      if (creds.tokens.expiresAt > Date.now() + REFRESH_BUFFER_MS && creds.tokens.access_token !== rejectedToken) {
        return creds.tokens.access_token
      }
      return this.refreshLocked(creds, signal)
    })
    this.refreshInFlight = run.finally(() => { this.refreshInFlight = null })
    return this.refreshInFlight
  }

  /** Persist the last in-band 402 quota observation (weekly credits). */
  async noteQuota(quota) {
    if (!Number.isFinite(quota?.resetAt)) return
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const file = join(this.dir, 'quota.json')
    const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(temp, JSON.stringify({
      memberType: typeof quota.memberType === 'string' ? quota.memberType : null,
      resetAt: quota.resetAt,
      observedAt: Date.now(),
    }), { mode: 0o600 })
    await rename(temp, file)
  }

  async readQuota() {
    try {
      const parsed = JSON.parse(await readFile(join(this.dir, 'quota.json'), 'utf8'))
      return Number.isFinite(parsed?.resetAt) ? parsed : null
    } catch {
      return null
    }
  }

  async models(signal) {
    if (this.modelsCache !== null && Date.now() - this.modelsCachedAt < 300_000) return this.modelsCache
    let token = await this.getAccessToken(signal)
    const send = bearer => {
      const timeout = requestSignal(signal, 10_000)
      return fetch(MODELS_URL, {
        headers: { accept: 'application/json', authorization: `Bearer ${bearer}` },
        redirect: 'error',
        signal: timeout.signal,
      }).finally(() => timeout.done())
    }
    let response
    try {
      response = await send(token)
      if (response.status === 401) {
        token = await this.getAccessToken(signal, token)
        response = await send(token)
      }
    } catch (error) {
      if (signal?.aborted) throw error
      if (this.modelsCache !== null) return this.modelsCache
      throw new QwenOAuthError('network_error', { stage: 'models' })
    }
    if (!response.ok) {
      if ((response.status >= 500 || response.status === 429) && this.modelsCache !== null) return this.modelsCache
      throw new QwenOAuthError(response.status === 401 ? 'invalid_token' : 'request_failed', { status: response.status, stage: 'models' })
    }
    const parsed = await response.json()
    const entries = Array.isArray(parsed?.data) ? parsed.data : []
    const seen = new Set()
    const models = []
    for (const entry of entries) {
      if (typeof entry?.id !== 'string' || !entry.id || seen.has(entry.id)) continue
      seen.add(entry.id)
      models.push({
        id: entry.id,
        name: entry.id,
        contextWindow: Number.isSafeInteger(entry.context_window_tokens) && entry.context_window_tokens > 0
          ? entry.context_window_tokens : undefined,
        inputModalities: Array.isArray(entry.input_modalities) ? entry.input_modalities : undefined,
      })
    }
    if (models.length === 0) throw new QwenOAuthError('invalid_response', { stage: 'models', description: 'Empty Qwen model catalog.' })
    this.modelsCache = models
    this.modelsCachedAt = Date.now()
    return models
  }
}