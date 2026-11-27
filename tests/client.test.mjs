import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Contract test with a minimal React stub: verifies the ModuleLoader factory,
// slot registration and component logic (RU/EN copy, account defaults).
// It does NOT prove browser rendering — that is checked in the real GUI.
const stateQueue = []
const ReactStub = {
  Fragment: 'Fragment',
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState: init => [stateQueue.length ? stateQueue.shift() : (typeof init === 'function' ? init() : init), () => {}],
  useEffect: () => {},
  useRef: init => ({ current: init }),
  useCallback: fn => fn,
  useSyncExternalStore: (_subscribe, get) => get(),
  useId: () => 'panel-id',
}
const translate = dict => (key, params) => String(dict[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => params?.[name] ?? '')

function loadBundle() {
  let loaded
  globalThis.window = { __ModuleLoader__: { load: entry => { loaded = entry } } }
  const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  new Function(code)()
  assert.equal(loaded.id, 'dsh-qwen-oauth')
  const primitives = {
    Button: 'Button', StateDot: 'StateDot', DisclosureRow: 'DisclosureRow', Menu: 'Menu', Input: 'Input',
  }
  return loaded.factory(id => {
    if (id === 'react') return ReactStub
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`Unexpected require: ${id}`)
  })
}

function fakeCtx(active = 'ru') {
  const registrations = []
  return {
    registrations,
    locale: { subscribe: () => () => {}, getLocale: () => ({ active }), register: () => () => {} },
    effect: fn => fn(),
    slots: {
      inject: (_name, fn) => fn(),
      register: (options, Component) => { registrations.push({ options, Component }); return () => {} },
    },
  }
}

function texts(node, out = []) {
  if (typeof node === 'string' || typeof node === 'number') out.push(String(node))
  else if (Array.isArray(node)) node.forEach(child => texts(child, out))
  else if (node !== null && typeof node === 'object') {
    if (typeof node.type === 'function') texts(node.type(node.props), out)
    else texts(node.children, out)
  }
  return out
}

function render(ctx) {
  const { Component } = ctx.registrations[0]
  return texts(Component({})).join(' ')
}

test('factory registers the settings section and the composer dock', () => {
  const bundle = loadBundle()
  assert.deepEqual(bundle.inject, ['slots', 'locale'])
  const ctx = fakeCtx()
  bundle.apply(ctx)
  assert.equal(ctx.registrations.length, 2)
  const section = ctx.registrations.find(entry => entry.options.name === 'settings.section')
  assert.equal(section.options.id, 'qwen-oauth')
  assert.equal(section.options.label(), 'Qwen · OAuth')
  const dock = ctx.registrations.find(entry => entry.options.name === 'conversation.composer.dock')
  assert.equal(dock.options.id, 'qwen-account-limits')
  assert.equal(dock.options.locale, 'qwenContext')
})

const ruDict = {
  label: 'Контекст Qwen', estimate: 'оценка', sample: 'последний запрос + оценка прироста',
  unknown: 'нет данных', details: 'x', plan: 'План', creditsReset: 'Сброс кредитов',
  loading: 'Лимиты Qwen: загрузка…', unavailable: 'Лимиты Qwen недоступны',
  empty: 'Qwen сообщает квоту только при исчерпании', refresh: 'Обновить',
  updated: 'Последнее получение: {time}', reset: 'Сброс: {time}', untilReset: 'До сброса: {time}',
  days: '{count} д', hours: '{count} ч', minutes: '{count} мин', seconds: '{count} с',
  credits: 'Недельные кредиты', explanation: 'Квота подписки Qwen.',
}

function dockComponent() {
  const bundle = loadBundle()
  const ctx = fakeCtx('ru')
  bundle.apply(ctx)
  return ctx.registrations.find(entry => entry.options.name === 'conversation.composer.dock').Component
}

const qwenRoute = { provider: 'qwen-oauth', model: 'qwen3.8-max' }
const qwenProjections = key => key === 'modelSelection'
  ? { next: qwenRoute }
  : { provider: qwenRoute.provider, model: qwenRoute.model, totalTokens: 1000, capacity: 10000, source: 'sample' }

test('dock renders the Codex-style pill and quota panel for a Qwen route', () => {
  const Component = dockComponent()
  stateQueue.length = 0
  stateQueue.push(
    [{ id: 'default', name: 'Default', provider: 'qwen-oauth', aliases: [] }],
    { authenticated: true, plan: 'pro', quota: { memberType: 'pro', resetAt: Date.now() + 86400000 } },
    false, false, Date.now(), 0, false, Date.now(),
  )
  const text = texts(Component({ t: translate(ruDict), useProjection: qwenProjections })).join(' ')
  assert.match(text, /Qwen/)
  assert.match(text, /10%/)
  assert.match(text, /Контекст Qwen/)
  assert.match(text, /План: pro/)
  assert.match(text, /Недельные кредиты · pro/)
  assert.match(text, /До сброса: 1 д/)
  assert.match(text, /Обновить/)
})

test('dock shows loading status before the first limits snapshot', () => {
  const Component = dockComponent()
  stateQueue.length = 0
  stateQueue.push(
    [{ id: 'default', name: 'Default', provider: 'qwen-oauth', aliases: [] }],
    undefined, false, false, undefined, 0, false, Date.now(),
  )
  const text = texts(Component({ t: translate(ruDict), useProjection: qwenProjections })).join(' ')
  assert.match(text, /Лимиты Qwen: загрузка…/)
})

test('dock renders nothing for a foreign route', () => {
  const Component = dockComponent()
  stateQueue.length = 0
  const useProjection = key => key === 'modelSelection' ? { next: { provider: 'openai-codex', model: 'gpt' } } : null
  assert.equal(Component({ t: translate(ruDict), useProjection }), null)
})

test('section renders Russian copy and default account', () => {
  const bundle = loadBundle()
  const ctx = fakeCtx('ru')
  bundle.apply(ctx)
  const text = render(ctx)
  assert.match(text, /Qwen · OAuth/)
  assert.match(text, /Войти по коду устройства/)
  assert.match(text, /Добавить аккаунт/)
  assert.match(text, /qwen-oauth/)
  assert.match(text, /Default/)
})

test('section renders English copy for en locale', () => {
  const bundle = loadBundle()
  const ctx = fakeCtx('en')
  bundle.apply(ctx)
  const text = render(ctx)
  assert.match(text, /Sign in with device code/)
  assert.match(text, /Add account/)
})