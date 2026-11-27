import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_HOME = join(homedir(), '.deepseek-harness', 'qwen')
export const BASE_PROVIDER = 'qwen-oauth'

const CYRILLIC = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh',
  щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
}

/** Provider-route slug for an account name; Cyrillic is transliterated, collisions get numeric suffixes. */
export function providerSlug(name, occupied) {
  const latin = String(name).toLowerCase()
    .split('')
    .map(char => CYRILLIC[char] ?? char)
    .join('')
  const base = latin.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'account'
  let slug = base
  let suffix = 0
  while (occupied.has(slug)) slug = `${base}-${++suffix}`
  return slug
}

function isAccount(entry) {
  return entry !== null && typeof entry === 'object'
    && typeof entry.id === 'string' && entry.id.length > 0
    && typeof entry.name === 'string' && entry.name.length > 0
    && typeof entry.provider === 'string' && entry.provider.length > 0
}

/** Named-account metadata. Credentials live elsewhere, per account; removing metadata never deletes them. */
export class AccountRegistry {
  constructor(home = DEFAULT_HOME) {
    this.home = home
    this.entries = [{ id: 'default', name: 'Default', provider: BASE_PROVIDER, aliases: [] }]
    this.listeners = new Set()
  }

  async load() {
    let raw
    try {
      raw = await readFile(join(this.home, 'accounts.json'), 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    const parsed = JSON.parse(raw)
    const accounts = Array.isArray(parsed?.accounts) ? parsed.accounts.filter(isAccount) : []
    if (accounts.length === 0) return
    if (!accounts.some(account => account.id === 'default')) {
      accounts.unshift({ id: 'default', name: 'Default', provider: BASE_PROVIDER, aliases: [] })
    }
    this.entries = accounts.map(account => ({
      id: account.id,
      name: account.name,
      provider: account.provider,
      aliases: Array.isArray(account.aliases) ? account.aliases.filter(alias => typeof alias === 'string') : [],
    }))
  }

  async save() {
    await mkdir(this.home, { recursive: true })
    const file = join(this.home, 'accounts.json')
    const temp = `${file}.${randomUUID()}.tmp`
    await writeFile(temp, JSON.stringify({ accounts: this.entries }, null, 2) + '\n', { mode: 0o600 })
    await rename(temp, file)
  }

  list() {
    return this.entries.map(account => ({ ...account, aliases: [...account.aliases] }))
  }

  get(id) {
    const account = this.entries.find(entry => entry.id === id)
    if (account === undefined) throw new Error(`Unknown Qwen account "${id}"`)
    return account
  }

  resolveProvider(provider) {
    const account = this.entries.find(entry => entry.provider === provider || entry.aliases.includes(provider))
    return account?.id ?? 'default'
  }

  async add(name) {
    const trimmed = String(name).trim().slice(0, 80)
    if (!trimmed) throw new Error('Account name must not be empty')
    const occupied = new Set(this.entries.flatMap(entry => [entry.provider, ...entry.aliases].map(route => route.replace(/^qwen-oauth-?/, ''))))
    const slug = providerSlug(trimmed, occupied)
    const account = {
      id: randomUUID(),
      name: trimmed,
      provider: slug === '' ? BASE_PROVIDER : `${BASE_PROVIDER}-${slug}`,
      aliases: [],
    }
    this.entries.push(account)
    await this.save()
    this.changed()
    return { ...account }
  }

  async rename(id, name) {
    const trimmed = String(name).trim().slice(0, 80)
    if (!trimmed) throw new Error('Account name must not be empty')
    const account = this.get(id)
    if (account.id === 'default') {
      account.name = trimmed
    } else {
      const occupied = new Set(this.entries.flatMap(entry => [entry.provider, ...entry.aliases].map(route => route.replace(/^qwen-oauth-?/, ''))))
      occupied.delete(account.provider.replace(/^qwen-oauth-?/, ''))
      const slug = providerSlug(trimmed, occupied)
      const nextProvider = `${BASE_PROVIDER}-${slug}`
      if (nextProvider !== account.provider) {
        account.aliases = [...new Set([...account.aliases, account.provider])]
        account.provider = nextProvider
      }
      account.name = trimmed
    }
    await this.save()
    this.changed()
    return { ...account, aliases: [...account.aliases] }
  }

  subscribe(fn) {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  changed() {
    for (const fn of this.listeners) fn()
  }
}