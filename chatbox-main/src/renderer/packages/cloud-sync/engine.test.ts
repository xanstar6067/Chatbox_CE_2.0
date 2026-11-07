import { describe, expect, it, vi } from 'vitest'
import { canonicalJson, createCipher, createSyncKey } from './crypto'
import { normalizeServerUrl, type RemoteRecord, type SyncAdapter, SyncEngine, type SyncState } from './engine'

type Doc = { text: string; attachment?: string }

function cloud() {
  let revision = 0
  const records = new Map<string, RemoteRecord>()
  let available = true
  let loseAck = false
  let race: (() => Promise<void>) | null = null
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    if (!available) throw new TypeError('network unavailable')
    const url = new URL(String(input))
    if (url.pathname === '/v1/changes') {
      const cursor = Number(url.searchParams.get('cursor'))
      const page = [...records.values()]
        .filter((record) => record.revision > cursor)
        .sort((a, b) => a.revision - b.revision)
        .slice(0, 2)
      return Response.json({
        records: page,
        cursor: page.at(-1)?.revision ?? cursor,
        hasMore: [...records.values()].some((record) => record.revision > (page.at(-1)?.revision ?? cursor)),
      })
    }
    if (race) {
      const run = race
      race = null
      await run()
    }
    const id = url.pathname.split('/').at(-1) ?? ''
    const body = JSON.parse(String(init?.body))
    if ((records.get(id)?.revision ?? 0) !== body.baseRevision) return Response.json({}, { status: 409 })
    records.set(id, { id, revision: ++revision, value: body.value })
    if (loseAck) {
      loseAck = false
      throw new TypeError('connection lost after commit')
    }
    return Response.json({ revision })
  }
  return {
    records,
    fetcher: fetcher as typeof fetch,
    setOffline: (value: boolean) => {
      available = !value
    },
    dropAck: () => {
      loseAck = true
    },
    beforeNextPut: (work: () => Promise<void>) => {
      race = work
    },
  }
}

function device(remote: ReturnType<typeof cloud>, key: string) {
  const docs = new Map<string, Doc>()
  let durable: SyncState = { cursor: 0, entries: {} }
  let rejectApply = false
  const adapter: SyncAdapter<Doc> = {
    list: async () => [...docs.keys()],
    read: async (id) => structuredClone(docs.get(id) ?? null),
    apply: (id, value, expected) => {
      if (rejectApply || canonicalJson(docs.get(id) ?? null) !== canonicalJson(expected))
        return Promise.reject(new Error('local_changed_during_sync'))
      if (value) docs.set(id, value)
      else docs.delete(id)
      return Promise.resolve()
    },
    preserve: (id, value) => {
      if (!docs.has(id)) docs.set(id, value)
      return Promise.resolve()
    },
    save: (state) => {
      durable = structuredClone(state)
      return Promise.resolve()
    },
  }
  let engine = new SyncEngine('https://sync.example', key, structuredClone(durable), adapter, remote.fetcher)
  return {
    docs,
    sync: () => engine.sync(),
    restart: () => {
      engine = new SyncEngine('https://sync.example', key, structuredClone(durable), adapter, remote.fetcher)
    },
    state: () => durable,
    failApply: (value: boolean) => {
      rejectApply = value
    },
  }
}

describe('encrypted multi-device chat sync', () => {
  it('calls browser fetch with its Window receiver', async () => {
    const remote = cloud()
    vi.stubGlobal('fetch', function (this: unknown, input: Parameters<typeof fetch>[0], init?: RequestInit) {
      expect(this).toBe(globalThis)
      return remote.fetcher(input, init)
    })
    try {
      const adapter: SyncAdapter<Doc> = {
        list: () => Promise.resolve([]),
        read: () => Promise.resolve(null),
        apply: () => Promise.resolve(),
        preserve: () => Promise.resolve(),
        save: () => Promise.resolve(),
      }
      const engine = new SyncEngine('https://sync.example', createSyncKey(), { cursor: 0, entries: {} }, adapter)
      await engine.sync()
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('saves chats and attachments, pulls paginated changes, and does not rewrite unchanged data', async () => {
    const remote = cloud(),
      key = createSyncKey(),
      a = device(remote, key),
      b = device(remote, key)
    for (let i = 0; i < 5; i++)
      a.docs.set(`chat-${i}`, { text: `hello ${i}`, attachment: 'data:image/png;base64,YWJj' })
    await a.sync()
    await b.sync()
    expect([...b.docs]).toEqual([...a.docs])
    const ciphertext = [...remote.records.values()].map((record) => record.value).join('')
    expect(ciphertext).not.toContain('hello')
    expect(ciphertext).not.toContain('data:image')
    const revisions = [...remote.records.values()].map((record) => record.revision)
    await a.sync()
    await b.sync()
    expect([...remote.records.values()].map((record) => record.revision)).toEqual(revisions)
  })

  it('uploads offline edits after an app restart and never resurrects an acknowledged deletion', async () => {
    const remote = cloud(),
      key = createSyncKey(),
      a = device(remote, key),
      b = device(remote, key)
    a.docs.set('chat', { text: 'first' })
    await a.sync()
    await b.sync()
    remote.setOffline(true)
    b.docs.set('chat', { text: 'edited offline' })
    await expect(b.sync()).rejects.toThrow()
    b.restart()
    remote.setOffline(false)
    await b.sync()
    await a.sync()
    expect(a.docs.get('chat')?.text).toBe('edited offline')
    a.docs.delete('chat')
    await a.sync()
    b.restart()
    await b.sync()
    await b.sync()
    expect(b.docs.has('chat')).toBe(false)
    expect(remote.records.get('chat')?.value).toBeNull()
  })

  it('preserves both concurrent edits and converges across two devices', async () => {
    const remote = cloud(),
      key = createSyncKey(),
      a = device(remote, key),
      b = device(remote, key)
    a.docs.set('chat', { text: 'base' })
    await a.sync()
    await b.sync()
    a.docs.set('chat', { text: 'edit A' })
    b.docs.set('chat', { text: 'edit B' })
    await a.sync()
    await b.sync()
    await a.sync()
    await b.sync()
    expect([...a.docs.values()].map((doc) => doc.text).sort()).toEqual(['edit A', 'edit B'])
    expect([...b.docs.values()].map((doc) => doc.text).sort()).toEqual(['edit A', 'edit B'])
    expect(a.docs.size).toBe(2)
  })

  it('preserves an offline edit when another device deleted the chat', async () => {
    const remote = cloud(),
      key = createSyncKey(),
      a = device(remote, key),
      b = device(remote, key)
    a.docs.set('chat', { text: 'base' })
    await a.sync()
    await b.sync()
    a.docs.delete('chat')
    b.docs.set('chat', { text: 'new offline text' })
    await a.sync()
    await b.sync()
    await a.sync()
    expect(a.docs.has('chat')).toBe(false)
    expect([...a.docs.values()]).toEqual([{ text: 'new offline text' }])
  })

  it('recovers a server commit whose acknowledgment was lost without duplicating chats', async () => {
    const remote = cloud(),
      key = createSyncKey(),
      a = device(remote, key)
    a.docs.set('chat', { text: 'keep me' })
    remote.dropAck()
    await expect(a.sync()).rejects.toThrow()
    a.restart()
    await a.sync()
    expect(a.docs.size).toBe(1)
    expect(remote.records.size).toBe(1)
  })

  it('retries CAS races and preserves both changes', async () => {
    const remote = cloud(),
      key = createSyncKey(),
      a = device(remote, key),
      b = device(remote, key)
    a.docs.set('chat', { text: 'base' })
    await a.sync()
    await b.sync()
    a.docs.set('chat', { text: 'A' })
    b.docs.set('chat', { text: 'B' })
    remote.beforeNextPut(() => a.sync())
    await expect(b.sync()).rejects.toThrow('retry_conflict')
    await b.sync()
    await a.sync()
    expect([...a.docs.values()].map((doc) => doc.text).sort()).toEqual(['A', 'B'])
  })

  it('does not acknowledge a download until local application succeeds', async () => {
    const remote = cloud(),
      key = createSyncKey(),
      a = device(remote, key),
      b = device(remote, key)
    a.docs.set('chat', { text: 'remote' })
    await a.sync()
    b.failApply(true)
    await expect(b.sync()).rejects.toThrow()
    expect(b.state().cursor).toBe(0)
    b.failApply(false)
    b.restart()
    await b.sync()
    expect(b.docs.get('chat')?.text).toBe('remote')
  })

  it('authenticates ciphertext and binds it to a conversation ID', async () => {
    const cipher = await createCipher(createSyncKey())
    const encrypted = await cipher.encrypt('one', { text: 'private' })
    await expect(cipher.decrypt('two', encrypted)).rejects.toThrow()
    const other = await createCipher(createSyncKey())
    await expect(other.decrypt('one', encrypted)).rejects.toThrow()
    const replacement = encrypted.slice(0, 20) + (encrypted[20] === 'A' ? 'B' : 'A') + encrypted.slice(21)
    await expect(cipher.decrypt('one', replacement)).rejects.toThrow()
  })

  it('requires HTTPS without embedded credentials or redirects', () => {
    for (const url of [
      'http://example.com',
      'https://user:pass@example.com',
      'https://example.com/path',
      'https://example.com/?x=1',
    ]) {
      expect(() => normalizeServerUrl(url)).toThrow()
    }
    expect(normalizeServerUrl('https://example.com:10443/')).toBe('https://example.com:10443')
  })
})
