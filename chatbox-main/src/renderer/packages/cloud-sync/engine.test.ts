import type { Session } from '@shared/types'
import { SessionSchema } from '@shared/types/session'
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
  let legacy = false
  const requests: string[] = []
  let bytes = 0
  const reply = (value: unknown, status = 200) => {
    bytes += JSON.stringify(value).length
    return Response.json(value, { status })
  }
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    if (!available) throw new TypeError('network unavailable')
    const url = new URL(String(input))
    requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
    if (url.pathname === '/v1/head') return reply(legacy ? {} : { revision }, legacy ? 404 : 200)
    if (url.pathname === '/v1/changes') {
      const cursor = Number(url.searchParams.get('cursor'))
      const page = [...records.values()]
        .filter((record) => record.revision > cursor)
        .sort((a, b) => a.revision - b.revision)
        .slice(0, 2)
      return reply({
        records:
          !legacy && url.searchParams.get('metadata') === '1'
            ? page.map((record) => (record.value === null ? record : { id: record.id, revision: record.revision }))
            : page,
        cursor: page.at(-1)?.revision ?? cursor,
        hasMore: [...records.values()].some((record) => record.revision > (page.at(-1)?.revision ?? cursor)),
      })
    }
    if (init?.method === 'GET') return reply(records.get(url.pathname.split('/').at(-1) ?? ''))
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
    requests,
    bytes: () => bytes,
    useLegacy: () => {
      legacy = true
    },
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

function device<T extends object = Doc>(remote: ReturnType<typeof cloud>, key: string) {
  let changed = (_id: string) => {}
  const docs = new (class extends Map<string, T> {
    set(id: string, value: T) {
      super.set(id, value)
      changed(id)
      return this
    }
    delete(id: string) {
      const result = super.delete(id)
      changed(id)
      return result
    }
  })()
  const reads: string[] = []
  const generating = new Set<string>()
  let durable: SyncState = { cursor: 0, entries: {} }
  let rejectApply = false
  const adapter: SyncAdapter<T> = {
    list: async () => [...docs.keys()],
    read: async (id) => {
      reads.push(id)
      if (generating.has(id)) throw new Error('generation_in_progress')
      return structuredClone(docs.get(id) ?? null)
    },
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
  changed = (id) => engine.markDirty([id])
  return {
    docs,
    reads,
    generating,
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
  it('syncs hidden character records independently of linked chats through the same endpoint', async () => {
    const remote = cloud()
    const key = createSyncKey()
    const a = device<Session>(remote, key)
    const b = device<Session>(remote, key)
    const card = { id: 'character-one', name: 'Элиза', messages: [], hidden: true, characterDescription: 'First' }
    a.docs.set(card.id, card)
    await a.sync()
    await b.sync()
    expect(SessionSchema.parse(b.docs.get(card.id))).toMatchObject(card)
    b.docs.set('story', { id: 'story', name: 'Story', messages: [], characterIds: [card.id] })
    await b.sync()
    await a.sync()
    expect(a.docs.get('story')?.characterIds).toEqual([card.id])
    a.docs.set(card.id, { ...card, characterDescription: 'Second' })
    await a.sync()
    await b.sync()
    expect(b.docs.get(card.id)?.characterDescription).toBe('Second')
    b.docs.delete(card.id)
    await b.sync()
    await a.sync()
    expect(a.docs.has(card.id)).toBe(false)
  })

  it('does not repeatedly download a remote chat while a local response is still generating', async () => {
    const remote = cloud(),
      key = createSyncKey(),
      a = device(remote, key),
      b = device(remote, key)
    a.docs.set('chat', { text: 'remote', attachment: 'x'.repeat(2_000_000) })
    await a.sync()
    b.docs.set('chat', { text: 'local response is generating' })
    b.generating.add('chat')
    const firstRequest = remote.requests.length
    await expect(b.sync()).rejects.toThrow('generation_in_progress')
    await expect(b.sync()).rejects.toThrow('generation_in_progress')
    expect(remote.requests.slice(firstRequest).filter((r) => r.startsWith('GET /v1/records/'))).toHaveLength(0)
    b.generating.clear()
    await b.sync()
    expect([...b.docs.values()].map((doc) => doc.text).sort()).toEqual(['local response is generating', 'remote'])
  })
  it('checks only a tiny revision and does not read history or blobs while idle', async () => {
    const remote = cloud(),
      a = device(remote, createSyncKey())
    a.docs.set('large-chat', { text: 'hello', attachment: 'x'.repeat(2_000_000) })
    await a.sync()
    const firstBytes = remote.bytes()
    const firstRequest = remote.requests.length
    a.reads.length = 0
    await a.sync() // Acknowledge our own upload using metadata only.
    await a.sync()
    expect(a.reads).toEqual([])
    expect(
      remote.requests.slice(firstRequest).filter((request) => request.startsWith('GET /v1/records/'))
    ).toHaveLength(0)
    expect(remote.bytes() - firstBytes).toBeLessThan(1024)
  })

  it('rechecks and uploads only the locally changed chat', async () => {
    const remote = cloud(),
      a = device(remote, createSyncKey())
    for (let i = 0; i < 20; i++) a.docs.set(`chat-${i}`, { text: 'base' })
    await a.sync()
    await a.sync()
    a.reads.length = 0
    a.docs.set('chat-5', { text: 'one changed chat' })
    await a.sync()
    expect(a.reads).toEqual(['chat-5'])
  })

  it('keeps a local edit made while the previous version is uploading queued for the next cycle', async () => {
    const remote = cloud(),
      key = createSyncKey(),
      a = device(remote, key)
    a.docs.set('chat', { text: 'first' })
    remote.beforeNextPut(async () => {
      a.docs.set('chat', { text: 'new edit during upload' })
      await Promise.resolve()
    })
    await a.sync()
    await a.sync()
    const b = device(remote, key)
    await b.sync()
    expect([...remote.records.values()]).toHaveLength(1)
    expect(a.state().entries.chat.revision).toBe(2)
    expect(b.docs.get('chat')?.text).toBe('new edit during upload')
  })

  it('retains compatibility with servers that return full records', async () => {
    const remote = cloud(),
      key = createSyncKey(),
      a = device(remote, key),
      b = device(remote, key)
    remote.useLegacy()
    a.docs.set('chat', { text: 'legacy' })
    await a.sync()
    await b.sync()
    expect(b.docs.get('chat')?.text).toBe('legacy')
  })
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
