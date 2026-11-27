import { QwenAdapter } from './adapter.js'
import './runtime.js'

export const name = 'llm-qwen-oauth'
export const inject = ['llm', 'qwenRuntime']

export function apply(ctx) {
  const registrations = new Map()
  const sync = () => {
    const accounts = ctx.qwenRuntime.accounts.list()
    for (const [id, entry] of registrations) {
      if (!accounts.some(account => account.id === id)) {
        entry.dispose()
        registrations.delete(id)
      }
    }
    for (const account of accounts) {
      const label = `Qwen · ${account.name}`
      const existing = registrations.get(account.id)
      if (existing) {
        if (existing.adapter.displayName !== label || existing.adapter.provider !== account.provider) {
          existing.adapter.provider = account.provider
          existing.adapter.displayName = label
          existing.dispose.replace([account.provider, ...account.aliases])
        }
        continue
      }
      const adapter = new QwenAdapter(ctx.qwenRuntime.clientFor(account.id), account.provider, label, ctx.get('attachments'))
      const dispose = ctx.llm.registerAdapter([account.provider, ...account.aliases], adapter)
      registrations.set(account.id, { dispose, adapter })
    }
  }
  sync()
  ctx.effect(() => ctx.qwenRuntime.subscribe(sync), 'qwen-oauth.adapters')
}

export default { name, inject, apply }