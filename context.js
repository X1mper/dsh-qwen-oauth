import { z } from 'zod'
import { deriveEventMessage } from '@deepseek-ai/dsh-session/surface'
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'

export const isQwenProvider = provider =>
  typeof provider === 'string' && (provider === 'qwen-oauth' || provider.startsWith('qwen-oauth-'))

const routeSchema = z.object({ provider: z.string(), model: z.string() })
const viewSchema = z.object({
  provider: z.string(), model: z.string(),
  totalTokens: z.number().nonnegative().nullable(),
  capacity: z.number().positive().nullable(),
  source: z.enum(['sample', 'estimated', 'unavailable']),
})
const stateSchema = z.object({
  route: routeSchema.nullable(),
  context: routeSchema.extend({ capacity: z.number().positive().nullable() }).nullable(),
  nodes: z.array(z.object({ seq: z.number().int(), tokens: z.number().nonnegative() })),
  tools: z.number().nonnegative(),
  surfaceTokens: z.number().nonnegative(),
  sample: z.number().nonnegative().nullable(),
  reliable: z.boolean(),
  view: viewSchema.nullable(),
})

const sameRoute = (a, b) => a !== null && b !== null && a.provider === b.provider && a.model === b.model

function publish(state) {
  const route = state.route
  const view = !route || !isQwenProvider(route.provider) ? null : {
    ...route,
    capacity: sameRoute(route, state.context) ? state.context.capacity : null,
    totalTokens: state.sample ?? (state.reliable ? state.surfaceTokens + state.tools : null),
    source: state.sample !== null ? 'sample' : state.reliable ? 'estimated' : 'unavailable',
  }
  return { ...state, view: JSON.stringify(view) === JSON.stringify(state.view) ? state.view : view }
}

/** Last-request occupancy from standard TokenUsage (cache reads are part of the
 * prompt), plus estimated surface growth. Numeric state only: no conversation text. */
function usageSample(usage, interrupted, route, source) {
  if (interrupted === true || !usage || !route) return null
  if (source?.provider !== route.provider || source?.model !== route.model) return null
  const input = Number(usage.inputTokens) + Number(usage.cacheReadTokens ?? 0)
  const output = Number(usage.outputTokens ?? 0)
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return null
  return input + output
}

export const qwenContextProjection = {
  key: 'qwenContext',
  stateVersion: 1,
  stateSchema,
  init: () => ({ route: null, context: null, nodes: [], tools: 0, surfaceTokens: 0, sample: null, reliable: true, view: null }),
  apply(state, event) {
    if (event.type === 'request/header') {
      const { provider, model } = event.data.header.config
      return publish({ ...state, route: { provider, model }, tools: estimateToolsTokens(event.data.header), sample: null })
    }
    if (event.type === 'request/context') {
      const { provider, model, contextWindow } = event.data
      const capacity = Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : null
      return publish({ ...state, context: { provider, model, capacity }, sample: null })
    }
    if (event.type === 'assistant/attempt') return publish({ ...state, sample: null })
    if (String(event.type) === 'image/offload') return publish({ ...state, sample: null, reliable: false })
    if (!('surfaceOp' in event) || event.surfaceOp === undefined) return state
    const message = deriveEventMessage(event)
    const tokens = message === null ? 0 : estimateMessage(message)
    let nodes = state.nodes
    let surfaceTokens = state.surfaceTokens
    let sample = state.sample
    let reliable = state.reliable
    if (event.surfaceOp === 'append') {
      nodes = [...nodes, { seq: event.seq, tokens }]
      surfaceTokens += tokens
      if (sample !== null) sample += tokens
    } else {
      const op = event.surfaceOp
      const start = nodes.findIndex(node => node.seq === op.startSeq)
      const end = nodes.findIndex(node => node.seq === op.endSeq)
      if (start < 0 || end < start) reliable = false
      else {
        surfaceTokens = Math.max(0, surfaceTokens - nodes.slice(start, end + 1).reduce((sum, node) => sum + node.tokens, 0) + tokens)
        if (start === 0 && end === nodes.length - 1) reliable = true
        nodes = [...nodes.slice(0, start), { seq: event.seq, tokens }, ...nodes.slice(end + 1)]
      }
      sample = null
    }
    if (event.type === 'assistant/message') {
      sample = state.route && isQwenProvider(state.route.provider)
        ? usageSample(event.data.usage, event.data.interrupted, state.route, event.data.message?.source)
        : null
    }
    return publish({ ...state, nodes, surfaceTokens, sample, reliable })
  },
  wire: { viewSchema: viewSchema.nullable(), view: state => state.view },
}

export const name = 'qwen-context-indicator'
export const inject = ['sessionProjections']

// 0.2.2 register() returns an awaitable ProjectionHandle; await it so the unit
// is fully registered before the fiber publishes consumers. The registration
// effect still rides the calling fiber and is released with it.
export async function apply(ctx) {
  await ctx.sessionProjections.register(qwenContextProjection)
}

export default { name, inject, apply }