// Minimal MCP Streamable HTTP client (JSON-RPC over POST, JSON or SSE replies).
// No dependencies; protocol surface used: initialize, notifications/initialized,
// tools/list, tools/call. One session per client instance.

function requestSignal(signal, ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  timer.unref()
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    done: () => clearTimeout(timer),
  }
}

export class McpHttpError extends Error {
  constructor(message, code, options = {}) {
    super(message, options)
    this.name = 'McpHttpError'
    this.code = code
    this.status = options.status
  }
}

export class McpStreamableClient {
  constructor(url, getToken, { timeoutMs = 30_000, maxBytes = 1_048_576 } = {}) {
    this.url = url
    this.getToken = getToken
    this.timeoutMs = timeoutMs
    this.maxBytes = maxBytes
    this.sessionId = null
    this.nextId = 1
  }

  headers(token) {
    const headers = {
      'content-type': 'application/json',
      'accept': 'application/json, text/event-stream',
      'authorization': `Bearer ${token}`,
    }
    if (this.sessionId !== null) headers['mcp-session-id'] = this.sessionId
    return headers
  }

  async post(body, signal, token) {
    const timeout = requestSignal(signal, this.timeoutMs)
    try {
      return await fetch(this.url, {
        method: 'POST',
        headers: this.headers(token),
        body: JSON.stringify(body),
        redirect: 'error',
        signal: timeout.signal,
      })
    } finally {
      timeout.done()
    }
  }

  async readBody(response) {
    const text = await response.text()
    if (text.length > this.maxBytes) throw new McpHttpError('MCP response exceeded its size limit', 'WEB_PROVIDER_PROTOCOL_ERROR')
    return text
  }

  parseReply(text, id) {
    // SSE: `data: {json}` lines; plain JSON otherwise.
    const messages = []
    if (text.trimStart().startsWith('{')) {
      messages.push(JSON.parse(text))
    } else {
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const data = trimmed.slice(5).trim()
        if (!data || data === '[DONE]') continue
        try { messages.push(JSON.parse(data)) } catch { /* ignore keep-alive noise */ }
      }
    }
    const reply = messages.find(message => message.id === id)
    if (reply === undefined) throw new McpHttpError('MCP reply missing for request', 'WEB_PROVIDER_PROTOCOL_ERROR')
    if (reply.error) {
      throw new McpHttpError(String(reply.error.message ?? 'MCP request failed'), 'WEB_PROVIDER_FAILED')
    }
    return reply.result
  }

  async rpc(method, params, signal) {
    const id = this.nextId++
    const body = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }
    let token = await this.getToken(signal)
    let response = await this.post(body, signal, token)
    if (response.status === 401) {
      token = await this.getToken(signal, token)
      response = await this.post(body, signal, token)
    }
    if (!response.ok) {
      throw new McpHttpError(`MCP HTTP ${response.status}`, response.status === 401 ? 'WEB_PROVIDER_CREDENTIAL_MISSING' : 'WEB_PROVIDER_FAILED', { status: response.status })
    }
    const sessionId = response.headers.get('mcp-session-id')
    if (sessionId !== null) this.sessionId = sessionId
    if (response.status === 202) return undefined
    return this.parseReply(await this.readBody(response), id)
  }

  async notify(method, params, signal) {
    const body = { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }
    const token = await this.getToken(signal)
    const response = await this.post(body, signal, token)
    if (!response.ok && response.status !== 202) {
      throw new McpHttpError(`MCP notification HTTP ${response.status}`, 'WEB_PROVIDER_FAILED', { status: response.status })
    }
    const sessionId = response.headers.get('mcp-session-id')
    if (sessionId !== null) this.sessionId = sessionId
  }

  async initialize(signal) {
    const result = await this.rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'dsh-qwen-oauth', version: '0.1.0' },
    }, signal)
    await this.notify('notifications/initialized', {}, signal)
    return result
  }
}