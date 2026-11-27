import { WebError } from '@deepseek-ai/dsh-web'
import { McpStreamableClient, McpHttpError } from './mcp.js'
import { QwenOAuthError } from './oauth.js'
import './runtime.js'

export const WEB_SEARCH_URL = 'https://api.qwen.ai/api/v1/mcp/web_search'
export const MAX_QUERY_CHARS = 500

function credentialError(error) {
  if (error instanceof QwenOAuthError) {
    if (error.code === 'session_changed' || error.code === 'invalid_grant' || error.code === 'invalid_token') {
      return new WebError('Sign in to Qwen in Settings → Qwen · OAuth to use web search', 'WEB_PROVIDER_CREDENTIAL_MISSING', { cause: error })
    }
    if (error.code === 'rate_limited') {
      return new WebError('Qwen OAuth is rate limited; retry later', 'WEB_PROVIDER_UNAVAILABLE', { cause: error })
    }
    return new WebError(`Qwen credential operation failed (${error.code})`, 'WEB_PROVIDER_UNAVAILABLE', { cause: error })
  }
  if (error instanceof McpHttpError) return new WebError(error.message, error.code, { cause: error })
  throw error
}

export function parseSearchText(text, maxResults) {
  const sources = []
  const seen = new Set()
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!/^https?:\/\/\S+$/.test(trimmed)) continue
    let url
    try { url = new URL(trimmed) } catch { continue }
    if (url.username || url.password || seen.has(url.href)) continue
    seen.add(url.href)
    sources.push({ url: url.href })
  }
  const bound = maxResults ?? sources.length
  return {
    content: text,
    sources: sources.slice(0, bound),
    truncated: sources.length > bound,
  }
}

/** Qwen subscription web search: MCP Streamable HTTP backend, Bearer per request. */
export class QwenWebSearchProvider {
  constructor(clientFor) {
    this.id = 'qwen-oauth'
    // 0.2.2 provider pickers display `title` (falling back to `id` when absent).
    this.title = 'Qwen (OAuth)'
    this.clientFor = clientFor
  }

  available() {
    return true
  }

  async search(request, signal) {
    const query = typeof request?.query === 'string' ? request.query.trim() : ''
    if (!query || query.length > MAX_QUERY_CHARS
      || (request.maxResults !== undefined && (!Number.isSafeInteger(request.maxResults) || request.maxResults < 1))) {
      throw new WebError('Invalid Qwen web search query or result limit', 'WEB_INVALID_REQUEST')
    }
    const client = this.clientFor()
    const getToken = async (sig, rejected) => {
      try {
        return await client.getAccessToken(sig, rejected)
      } catch (error) {
        throw credentialError(error)
      }
    }
    const mcp = new McpStreamableClient(WEB_SEARCH_URL, getToken, { timeoutMs: 120_000 })
    try {
      await mcp.initialize(signal)
      const listing = await mcp.rpc('tools/list', {}, signal)
      if (!Array.isArray(listing?.tools) || !listing.tools.some(tool => tool?.name === 'web_search')) {
        throw new WebError('Qwen web search backend does not expose web_search', 'WEB_PROVIDER_PROTOCOL_ERROR')
      }
      const result = await mcp.rpc('tools/call', { name: 'web_search', arguments: { query } }, signal)
      if (result?.isError === true) {
        const message = (result?.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join(' ')
        throw new WebError(message || 'Qwen web search failed', 'WEB_PROVIDER_FAILED')
      }
      const text = (result?.content ?? [])
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('\n\n')
      if (!text.trim()) throw new WebError('Qwen web search returned no content', 'WEB_PROVIDER_PROTOCOL_ERROR')
      return parseSearchText(text, request.maxResults)
    } catch (error) {
      if (signal?.aborted) throw error
      throw credentialError(error)
    }
  }
}

export const name = 'qwen-web-search'
export const inject = ['qwenRuntime', 'web']

export function apply(ctx) {
  const current = () => ctx.get('agents')?.currentInitiator?.()?.session
  const clientFor = () => {
    const route = current()?.requestContext?.()
    const id = typeof route?.provider === 'string'
      ? ctx.qwenRuntime.accounts.resolveProvider(route.provider)
      : 'default'
    return ctx.qwenRuntime.clientFor(id)
  }
  ctx.effect(() => ctx.web.registerSearchProvider(new QwenWebSearchProvider(clientFor)), 'qwen-web-search.provider')
}

export default { name, inject, apply }