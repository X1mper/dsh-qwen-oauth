import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { qwenContextProjection as p, apply, isQwenProvider } from '../context.js'

const packages = process.env.DSH_PACKAGES ?? new URL('../node_modules/', import.meta.url).pathname
const require = createRequire(join(packages, '_qwen-context.cjs'))
const load = id => import(pathToFileURL(require.resolve(id)))
const { Context } = await load('@deepseek-ai/cordis')
const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection')
const { Session } = await load('@deepseek-ai/dsh-session')
const { createUserMessage, createAssistantMessage } = await load('@deepseek-ai/dsh-llm/message')
const { estimateMessage } = await load('@deepseek-ai/dsh-token-meter/estimate')

const route = { provider: 'qwen-oauth', model: 'qwen3.8-max' }
const usage = { inputTokens: 700, cacheReadTokens: 1300, outputTokens: 313, totalTokens: 2313 }

function fixture() {
  const session = Session.create('qwen-indicator-test')
  let state = p.init()
  const append = (type, data, meta) => {
    const event = session.append(type, data, meta)
    state = p.apply(state, event)
    p.stateSchema.parse(state)
    return event
  }
  const view = () => p.wire.view(state)
  const user = text => append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }), { surfaceOp: 'append' })
  const answer = (u, extra = {}) => append('assistant/message', {
    turn: 1, step: 1, stream: [],
    message: createAssistantMessage({ source: route, content: [{ type: 'text', text: 'Answer' }] }),
    usage: u, ...extra,
  }, { surfaceOp: 'append' })
  append('request/header', { header: { config: route }, reason: 'initial' })
  append('request/context', { ...route, contextWindow: 10000 })
  return { session, append, user, answer, view, state: () => state }
}

test('route filter accepts base and named account routes only', () => {
  assert.equal(isQwenProvider('qwen-oauth'), true)
  assert.equal(isQwenProvider('qwen-oauth-rabochiy'), true)
  assert.equal(isQwenProvider('openai-codex'), false)
  assert.equal(isQwenProvider(undefined), false)
})

test('sample uses full prompt occupancy including cache reads', () => {
  const h = fixture()
  h.user('task')
  h.answer(usage)
  assert.equal(h.view().totalTokens, 2313)
  assert.equal(h.view().capacity, 10000)
  assert.equal(h.view().source, 'sample')
  const event = h.user('more work')
  assert.equal(h.view().totalTokens, 2313 + estimateMessage(event.data))
  assert.equal(JSON.stringify(h.state()).includes('more work'), false)
})

test('interrupted answers and foreign sources fall back to estimate', () => {
  const h = fixture()
  h.user('task')
  h.answer(usage, { interrupted: true })
  assert.equal(h.view().source, 'estimated')
  h.append('assistant/message', {
    turn: 1, step: 2, stream: [],
    message: createAssistantMessage({ source: { provider: 'openai-codex', model: 'gpt' }, content: [{ type: 'text', text: 'x' }] }),
    usage,
  }, { surfaceOp: 'append' })
  assert.equal(h.view().source, 'estimated')
})

test('replacement invalidates the sample and reprices the surface', () => {
  const h = fixture()
  const a = h.user('long '.repeat(1000))
  const b = h.answer(usage)
  h.append('user/message', createUserMessage({ source: { kind: 'compact-checkpoint', compactionId: 'test' }, content: [{ type: 'text', text: 'summary' }] }), { surfaceOp: { op: 'replace', startSeq: a.seq, endSeq: b.seq }, sourceEventSeqs: [a.seq, b.seq] })
  assert.equal(h.view().source, 'estimated')
  assert.ok(h.view().totalTokens < 100)
  assert.equal(h.state().nodes.length, 1)
})

test('route changes never mix capacities; foreign routes publish null', () => {
  const h = fixture()
  h.answer(usage)
  h.append('request/header', { header: { config: { ...route, model: 'qwen4-max' } }, reason: 'change' })
  assert.equal(h.view().capacity, null)
  h.append('request/context', { ...route, model: 'qwen4-max', contextWindow: 20000 })
  assert.equal(h.view().capacity, 20000)
  h.append('request/header', { header: { config: { provider: 'other', model: 'x' } }, reason: 'change' })
  assert.equal(h.view(), null)
})

test('image offload marks the estimate unavailable', () => {
  const h = fixture()
  h.answer(usage)
  const state = p.apply(h.state(), { type: 'image/offload', seq: 99, data: {} })
  assert.equal(state.view.source, 'unavailable')
  assert.equal(state.view.totalTokens, null)
})

test('projection registers and replays a serialized session', async () => {
  const h = fixture()
  h.user('task')
  h.answer(usage)
  const seed = Array.from({ length: h.session.seq }, (_, i) => h.session.eventAt(i))
  const replay = Session.create('qwen-indicator-replay', JSON.parse(JSON.stringify(seed)))
  const ctx = new Context()
  const registry = new SessionProjectionRegistry(ctx)
  await apply(ctx)
  const snapshot = registry.snapshot(replay)
  assert.deepEqual(snapshot.values.qwenContext, h.view())
})