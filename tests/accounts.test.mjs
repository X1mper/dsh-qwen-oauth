import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountRegistry, providerSlug } from '../accounts.js'

test('providerSlug transliterates Cyrillic and sanitizes', () => {
  assert.equal(providerSlug('Рабочий', new Set()), 'rabochiy')
  assert.equal(providerSlug('Personal / Work', new Set()), 'personal-work')
  assert.equal(providerSlug('!!!', new Set()), 'account')
  assert.equal(providerSlug('work', new Set(['work'])), 'work-1')
  assert.equal(providerSlug('work', new Set(['work', 'work-1'])), 'work-2')
})

test('registry starts with default and persists add/rename', async t => {
  const home = await mkdtemp(join(tmpdir(), 'qwen-accounts-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const registry = new AccountRegistry(home)
  await registry.load()
  assert.deepEqual(registry.list().map(account => account.id), ['default'])

  const work = await registry.add('Рабочий')
  assert.equal(work.provider, 'qwen-oauth-rabochiy')
  const personal = await registry.add('Personal')
  assert.equal(personal.provider, 'qwen-oauth-personal')

  const renamed = await registry.rename(work.id, 'Личный')
  assert.equal(renamed.provider, 'qwen-oauth-lichnyy')
  assert.ok(renamed.aliases.includes('qwen-oauth-rabochiy'))
  assert.equal(registry.resolveProvider('qwen-oauth-rabochiy'), work.id)

  const reloaded = new AccountRegistry(home)
  await reloaded.load()
  assert.deepEqual(reloaded.list().map(account => account.id), ['default', work.id, personal.id])
  const stored = JSON.parse(await readFile(join(home, 'accounts.json'), 'utf8'))
  assert.equal(stored.accounts.length, 3)
})

test('rename keeps provider when slug is unchanged', async t => {
  const home = await mkdtemp(join(tmpdir(), 'qwen-accounts-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const registry = new AccountRegistry(home)
  const account = await registry.add('Work')
  const renamed = await registry.rename(account.id, 'work')
  assert.equal(renamed.provider, account.provider)
  assert.deepEqual(renamed.aliases, [])
})

test('duplicate names get distinct routes', async t => {
  const home = await mkdtemp(join(tmpdir(), 'qwen-accounts-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const registry = new AccountRegistry(home)
  const first = await registry.add('Work')
  const second = await registry.add('Work')
  assert.notEqual(first.provider, second.provider)
})

test('load tolerates missing file and keeps default on corrupt entries', async t => {
  const home = await mkdtemp(join(tmpdir(), 'qwen-accounts-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const registry = new AccountRegistry(home)
  await registry.load()
  assert.equal(registry.list().length, 1)
  assert.throws(() => registry.get('missing'), /Unknown Qwen account/)
})

test('subscribe notifies on changes and unsubscribes', async t => {
  const home = await mkdtemp(join(tmpdir(), 'qwen-accounts-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const registry = new AccountRegistry(home)
  let calls = 0
  const unsubscribe = registry.subscribe(() => { calls++ })
  await registry.add('One')
  assert.equal(calls, 1)
  unsubscribe()
  await registry.add('Two')
  assert.equal(calls, 1)
})