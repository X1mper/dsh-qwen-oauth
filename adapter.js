import {
  LlmAdapter,
  LlmError,
  attributionHeaders,
  projectImagesForTextModel,
  projectFilesToText,
  projectOffloadedImages,
  offloadedImageText,
  isContextWindowExceededError,
  isQuotaExceededError,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  QUOTA_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  INVALID_CREDENTIAL_CODE,
  ToolCallId,
  ProviderRequestId,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import { QwenOAuthError } from './oauth.js'

export const INFERENCE_BASE_URL = 'https://api.qwen.ai/compatible-mode/v1'

// Client-side thinking capability, mirroring Qwen Code CLI 0.28.6 subscription defaults.
const THINKING_EFFORTS = ['low', 'medium', 'xhigh']
const THINKING_BUDGET = { low: 4096, medium: 16384, high: 32768, xhigh: 32768, max: 32768 }
const THINKING_BUDGET_QWEN4_MAX = { low: 4096, medium: 131072, high: 131072, xhigh: 262144, max: 262144 }

export function thinkingParams(model, effort) {
  if (effort === undefined) return {}
  const table = /^qwen4-max/.test(model) ? THINKING_BUDGET_QWEN4_MAX : THINKING_BUDGET
  const budget = table[String(effort)]
  if (budget === undefined) return { enable_thinking: true }
  return { enable_thinking: true, thinking_budget: budget }
}

export function credentialFailure(error) {
  if (!(error instanceof QwenOAuthError)) throw error
  if (error.code === 'session_changed' || error.code === 'invalid_grant' || error.code === 'invalid_token') {
    return new LlmError('Qwen is not signed in. Use Settings → Qwen · OAuth to sign in.', 'MISSING_CREDENTIAL', { cause: error })
  }
  if (error.code === 'rate_limited') {
    return new LlmError('Qwen OAuth is rate limited; retry later.', 'RATE_LIMIT', {
      ...(error.retryAfterMs !== undefined ? { providerRetryAfterMs: error.retryAfterMs } : {}),
      cause: error,
    })
  }
  return new LlmError(`Qwen credential operation failed (${error.code}).`, 'UNKNOWN', { cause: error })
}

function textOf(content) {
  return content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/** Harness history is authoritative; every request carries the full derived conversation. */
export function wireMessages(options) {
  const messages = []
  if (options.system) messages.push({ role: 'system', content: options.system })
  for (const message of options.messages) {
    if (message.role === 'developer') continue
    if (message.role === 'system') {
      const text = textOf(message.content)
      if (text) messages.push({ role: 'system', content: text })
      continue
    }
    if (message.role === 'user') {
      messages.push({ role: 'user', content: textOf(message.content) })
      continue
    }
    if (message.role === 'assistant') {
      const toolCalls = message.content
        .filter(block => block.type === 'tool-call')
        .map(block => ({
          id: String(block.id),
          type: 'function',
          function: { name: block.name, arguments: block.arguments },
        }))
      const text = textOf(message.content)
      const wire = { role: 'assistant', content: text || (toolCalls.length ? null : '') }
      if (toolCalls.length) wire.tool_calls = toolCalls
      const reasoningText = message.content
        .filter(block => block.type === 'reasoning')
        .map(block => block.text)
        .join('')
      if (reasoningText) {
        wire.reasoning_content = reasoningText
        // CLI mirrors reasoning_content to `reasoning` for qwen3* history.
        if (/^qwen3/.test(options.model ?? '')) wire.reasoning = reasoningText
      }
      messages.push(wire)
      continue
    }
    if (message.role === 'tool') {
      messages.push({
        role: 'tool',
        tool_call_id: String(message.toolCallId),
        content: textOf(message.content),
      })
    }
  }
  return messages
}

export function wireTools(tools) {
  return (tools ?? []).map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }))
}

/** OpenAI folds cache hits into prompt_tokens; Harness counts are disjoint. */
export function tokenUsage(usage) {
  if (usage === null || typeof usage !== 'object') return undefined
  const prompt = Number(usage.prompt_tokens ?? 0)
  const completion = Number(usage.completion_tokens ?? 0)
  const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? 0)
  const result = {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: completion,
  }
  if (cached > 0) result.cacheReadTokens = cached
  const reasoning = Number(usage.completion_tokens_details?.reasoning_tokens ?? 0)
  if (reasoning > 0) result.reasoningTokens = reasoning
  const total = Number(usage.total_tokens ?? 0)
  if (total > 0 && total >= prompt + completion) result.totalTokens = total
  return result
}

/** In-band subscription quota: 402 insufficient_quota carries the weekly-credit reset. */
export function parseQuota(bodyText) {
  try {
    const parsed = JSON.parse(bodyText)
    const error = parsed?.error ?? parsed
    if (error?.quota && Number.isFinite(error.quota.reset_at)) {
      return {
        memberType: typeof error.quota.member_type === 'string' ? error.quota.member_type : null,
        resetAt: error.quota.reset_at * 1000,
      }
    }
  } catch { /* not JSON */ }
  return undefined
}

// Harness 0.2.2 narrows LlmError codes to the built-in failure taxonomy
// (LLM_FAILURE_CODES): 5xx -> SERVER, malformed stream -> MALFORMED_RESPONSE,
// unclassified credential failure -> UNKNOWN. Retry policy routes on these.
export function classifyFailure(status, bodyText, requestId) {
  let detail = bodyText
  let quotaNote = ''
  try {
    const parsed = JSON.parse(bodyText)
    const error = parsed?.error ?? parsed
    detail = [error?.code, error?.type, error?.message].filter(Boolean).join(' ') || bodyText
    const quota = parseQuota(bodyText)
    if (quota) {
      quotaNote = ` Weekly credits (${quota.memberType ?? 'subscription'}) reset at ${new Date(quota.resetAt).toISOString()}.`
    }
  } catch { /* keep raw text */ }
  let code
  if (isContextWindowExceededError(detail)) code = CONTEXT_WINDOW_EXCEEDED_CODE
  else if (isQuotaExceededError(detail)) code = QUOTA_EXCEEDED_CODE
  else if (status === 401 || status === 403) code = INVALID_CREDENTIAL_CODE
  else if (status === 429) code = 'RATE_LIMIT'
  else if (status >= 500) code = 'SERVER'
  else code = 'INVALID_REQUEST'
  const options = { status }
  if (requestId) options.requestId = ProviderRequestId(requestId)
  return new LlmError(`Qwen request failed: ${detail.slice(0, 400)}${quotaNote}`, code, options)
}

async function boundedText(response, limit = 65536) {
  const reader = response.body?.getReader()
  if (reader === undefined) return ''
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < limit) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return text.slice(0, limit)
}

const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** OpenAI-compatible multimodal projection: user images become data-URL parts.
 * Tool-result images stay textual (the wire's tool role carries text only). */
export async function wireMessagesMultimodal(options, store, signal) {
  const messages = []
  if (options.system) messages.push({ role: 'system', content: options.system })
  for (const message of options.messages) {
    if (message.role === 'developer') continue
    if (message.role === 'system') {
      const text = textOf(message.content)
      if (text) messages.push({ role: 'system', content: text })
      continue
    }
    if (message.role === 'user') {
      const parts = []
      let hasImage = false
      for (const block of message.content) {
        if (block.type === 'text') {
          parts.push({ type: 'text', text: block.text })
        } else if (block.type === 'image') {
          if (block.offloaded === true) {
            parts.push({ type: 'text', text: offloadedImageText(block.attachment) })
            continue
          }
          signal?.throwIfAborted()
          const image = await store.readImage(block.attachment, signal)
          if (!IMAGE_MEDIA_TYPES.includes(image.ref.mediaType)) {
            throw new LlmError('Unsupported image media type', 'UNSUPPORTED_CONTENT')
          }
          const url = `data:${image.ref.mediaType};base64,${Buffer.from(image.data).toString('base64')}`
          parts.push({ type: 'image_url', image_url: { url } })
          hasImage = true
        }
      }
      messages.push({ role: 'user', content: hasImage ? parts : parts.map(part => part.text).join('') })
      continue
    }
    if (message.role === 'assistant') {
      const toolCalls = message.content
        .filter(block => block.type === 'tool-call')
        .map(block => ({ id: String(block.id), type: 'function', function: { name: block.name, arguments: block.arguments } }))
      const text = textOf(message.content)
      const wire = { role: 'assistant', content: text || (toolCalls.length ? null : '') }
      if (toolCalls.length) wire.tool_calls = toolCalls
      const reasoningText = message.content.filter(block => block.type === 'reasoning').map(block => block.text).join('')
      if (reasoningText) {
        wire.reasoning_content = reasoningText
        if (/^qwen3/.test(options.model ?? '')) wire.reasoning = reasoningText
      }
      messages.push(wire)
      continue
    }
    if (message.role === 'tool') {
      let text = textOf(message.content)
      for (const block of message.content) {
        if (block.type === 'image') {
          const identity = block.attachment.name ?? String(block.attachment.attachmentId)
          text += `\n[tool result image omitted from wire: ${identity}]`
        }
      }
      messages.push({ role: 'tool', tool_call_id: String(message.toolCallId), content: text })
    }
  }
  return messages
}

export class QwenAdapter extends LlmAdapter {
  constructor(client, provider = 'qwen-oauth', displayName = 'Qwen (OAuth)', attachments = undefined) {
    super()
    this.client = client
    this.provider = provider
    this.displayName = displayName
    this.attachments = attachments
    this.baseUrl = client.baseUrl ?? INFERENCE_BASE_URL
  }

  modalities(model) {
    return this.attachments !== undefined && model?.inputModalities?.includes('image')
      ? ['text', 'image']
      : ['text']
  }

  providerInfo(provider = this.provider) {
    return { id: provider, name: this.displayName }
  }

  async listModels(provider = this.provider) {
    if (provider !== this.provider) return []
    let models
    try {
      models = await this.client.models()
    } catch (error) {
      throw credentialFailure(error)
    }
    return models.map(model => ({
      provider: this.provider,
      id: model.id,
      name: model.name ?? model.id,
      description: model.description,
      inputModalities: this.modalities(model),
    }))
  }

  async resolveModel(provider, modelId) {
    let models
    try {
      models = await this.client.models()
    } catch (error) {
      throw credentialFailure(error)
    }
    const model = models.find(entry => entry.id === modelId)
    if (model === undefined) throw new LlmError(`Qwen has no available model "${modelId}"`, 'UNKNOWN_MODEL')
    return {
      provider,
      id: modelId,
      name: model.name ?? modelId,
      description: model.description,
      inputModalities: this.modalities(model),
      ...(Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0
        ? { context: { contextWindow: model.contextWindow } }
        : {}),
      reasoning: {
        efforts: THINKING_EFFORTS.map(effort => ({ id: ReasoningEffortId(effort), name: effort })),
        defaultEffort: ReasoningEffortId('medium'),
      },
    }
  }

  async * stream(options) {
    const signal = options.signal
    let catalog
    try {
      catalog = await this.client.models()
    } catch (error) {
      throw credentialFailure(error)
    }
    const info = catalog.find(model => model.id === options.model)
    const vision = this.attachments !== undefined && info?.inputModalities?.includes('image')
    let messages = projectOffloadedImages(options.messages, offloadedImageText)
    messages = projectFilesToText(messages, () => undefined)
    const wire = vision
      ? await wireMessagesMultimodal({ ...options, messages }, this.attachments, signal)
      : wireMessages({ ...options, messages: projectImagesForTextModel(messages) })
    const body = {
      model: options.model,
      messages: wire,
      stream: true,
      stream_options: { include_usage: true },
    }
    const tools = wireTools(options.tools)
    if (tools.length) {
      body.tools = tools
      body.tool_choice = 'auto'
    }
    if (options.temperature !== undefined) body.temperature = options.temperature
    if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens
    if (options.stop?.length) body.stop = options.stop
    Object.assign(body, thinkingParams(options.model, options.reasoningEffort))

    const payload = JSON.stringify(body)
    let token
    let response
    try {
      token = await this.client.getAccessToken(signal)
      response = await this.send(payload, token, signal)
      if (response.status === 401) {
        token = await this.client.getAccessToken(signal, token)
        response = await this.send(payload, token, signal)
      }
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof QwenOAuthError) throw credentialFailure(error)
      throw error
    }
    if (!response.ok) {
      const text = await boundedText(response)
      const quota = parseQuota(text)
      if (quota) await this.client.noteQuota?.(quota).catch(() => {})
      throw classifyFailure(response.status, text, response.headers.get('x-request-id'))
    }
    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('application/json')) {
      const text = await boundedText(response)
      throw classifyFailure(response.status, text, response.headers.get('x-request-id'))
    }
    yield* this.parseStream(response, signal)
  }

  send(payload, token, signal) {
    return fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${token}`,
        'content-type': 'application/json',
        'accept': 'text/event-stream',
        ...attributionHeaders(),
      },
      body: payload,
      redirect: 'error',
      ...(signal ? { signal } : {}),
    })
  }

  async * parseStream(response, signal) {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let text = ''
    let reasoning = ''
    let textOpen = false
    let reasoningOpen = false
    const toolCalls = new Map()
    let finishReason
    let usage
    let sawChunk = false

    const openTool = (wireIndex, id, name) => {
      const index = 2 + toolCalls.size
      const call = { index, id: ToolCallId(id), name, arguments: '' }
      toolCalls.set(wireIndex, call)
      return call
    }

    try {
      while (true) {
        signal?.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let newline
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          if (data === '[DONE]') continue
          let chunk
          try {
            chunk = JSON.parse(data)
          } catch {
            throw new LlmError('Malformed Qwen stream chunk', 'MALFORMED_RESPONSE')
          }
          sawChunk = true
          if (chunk.error) {
            throw classifyFailure(200, JSON.stringify(chunk), chunk.request_id ?? chunk.id)
          }
          if (chunk.usage) usage = tokenUsage(chunk.usage)
          const choice = chunk.choices?.[0]
          if (choice === undefined) continue
          const delta = choice.delta ?? {}
          const thought = delta.reasoning_content ?? delta.reasoning ?? delta.thinking
          if (typeof thought === 'string' && thought.length > 0) {
            if (!reasoningOpen) {
              reasoningOpen = true
              yield { type: 'block-start', index: 1, blockType: 'reasoning' }
            }
            reasoning += thought
            yield { type: 'reasoning-delta', index: 1, text: thought }
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            if (!textOpen) {
              textOpen = true
              yield { type: 'block-start', index: 0, blockType: 'text' }
            }
            text += delta.content
            yield { type: 'text-delta', index: 0, text: delta.content }
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const wire of delta.tool_calls) {
              const wireIndex = Number(wire.index ?? 0)
              let call = toolCalls.get(wireIndex)
              if (call === undefined) {
                if (typeof wire.id !== 'string' || !wire.id) {
                  throw new LlmError('Qwen tool call delta missing id', 'MALFORMED_RESPONSE')
                }
                call = openTool(wireIndex, wire.id, wire.function?.name ?? '')
                yield { type: 'block-start', index: call.index, blockType: 'tool-call' }
              }
              const name = wire.function?.name
              if (typeof name === 'string' && name.length > 0 && !call.name) call.name = name
              const argumentsDelta = wire.function?.arguments
              if (typeof argumentsDelta === 'string' && argumentsDelta.length > 0) {
                call.arguments += argumentsDelta
                yield {
                  type: 'tool-call-delta',
                  index: call.index,
                  id: call.id,
                  ...(call.name ? { name: call.name } : {}),
                  argumentsDelta,
                }
              }
            }
          }
          if (choice.finish_reason != null) finishReason = choice.finish_reason
        }
      }
    } finally {
      await reader.cancel().catch(() => {})
    }

    if (!sawChunk) throw new LlmError('Qwen returned an empty stream', EMPTY_RESPONSE_CODE)
    if (textOpen) yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    if (reasoningOpen) yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: reasoning } }
    for (const call of toolCalls.values()) {
      yield {
        type: 'block-end',
        index: call.index,
        block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments },
      }
    }
    if (!textOpen && !reasoningOpen && toolCalls.size === 0) {
      throw new LlmError('Qwen completed without any content', EMPTY_RESPONSE_CODE)
    }
    if (usage !== undefined) yield { type: 'usage', usage }
    const kind = toolCalls.size > 0 || finishReason === 'tool_calls' ? 'tool-calls'
      : finishReason === 'length' ? 'max-tokens'
      : 'stop'
    yield { type: 'finish', reason: { kind } }
  }
}