import { Service } from '@deepseek-ai/cordis'
import { AccountRegistry, DEFAULT_HOME } from './accounts.js'
import { QwenClient } from './oauth.js'

/** Shared owner of Qwen accounts, credentials and per-account protocol clients. */
export class QwenRuntime extends Service {
  constructor(ctx, config = {}) {
    super(ctx, 'qwenRuntime')
    this.accounts = new AccountRegistry(config.home ?? DEFAULT_HOME)
    this.clients = new Map()
    ctx.effect(() => () => {
      for (const client of this.clients.values()) client.dispose()
      this.clients.clear()
    }, 'qwen-runtime.close')
  }

  clientFor(id) {
    this.accounts.get(id)
    let client = this.clients.get(id)
    if (client === undefined) {
      client = new QwenClient(this.accounts.home, id)
      this.clients.set(id, client)
    }
    return client
  }

  subscribe(fn) {
    return this.accounts.subscribe(fn)
  }
}

export const name = 'qwen-runtime'

export async function apply(ctx, config = {}) {
  const runtime = new QwenRuntime(ctx, config)
  await runtime.accounts.load()
}

export default { name, apply }