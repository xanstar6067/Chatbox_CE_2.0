import { expect, it } from 'vitest'
import { canonicalJson, createSyncKey } from './crypto'
import { type SyncAdapter, SyncEngine, type SyncState } from './engine'

const url = process.env.CHATBOX_SYNC_TEST_URL

it.skipIf(!url)(
  'syncs two independent devices through the deployed HTTPS service',
  async () => {
    const key = createSyncKey()
    type Chat = { title: string; messages: string[]; attachment: string }
    const device = () => {
      const docs = new Map<string, Chat>()
      let durable: SyncState = { cursor: 0, entries: {} }
      const adapter: SyncAdapter<Chat> = {
        list: () => Promise.resolve([...docs.keys()]),
        read: (id) => Promise.resolve(structuredClone(docs.get(id) ?? null)),
        apply: (id, value, expected) => {
          if (canonicalJson(docs.get(id) ?? null) !== canonicalJson(expected))
            return Promise.reject(new Error('changed'))
          if (value) docs.set(id, value)
          else docs.delete(id)
          return Promise.resolve()
        },
        preserve: (id, value) => {
          docs.set(id, value)
          return Promise.resolve()
        },
        save: (state) => {
          durable = state
          return Promise.resolve()
        },
      }
      let engine = new SyncEngine(url ?? '', key, structuredClone(durable), adapter)
      return {
        docs,
        sync: () => {
          engine.markAllDirty()
          return engine.sync()
        },
        request: () => engine.request('/v1/vault', 'POST'),
        restart: () => {
          engine = new SyncEngine(url ?? '', key, structuredClone(durable), adapter)
        },
      }
    }
    const a = device(),
      b = device()
    await a.request()
    a.docs.set('live-integration', {
      title: 'Live sync test',
      messages: ['hello'],
      attachment: 'data:text/plain;base64,dGVzdA==',
    })
    await a.sync()
    await b.sync()
    expect(b.docs.get('live-integration')).toEqual(a.docs.get('live-integration'))
    b.docs.get('live-integration')?.messages.push('reply from second device')
    b.restart()
    await b.sync()
    await a.sync()
    expect(a.docs.get('live-integration')?.messages).toHaveLength(2)
    a.docs.delete('live-integration')
    await a.sync()
    b.restart()
    await b.sync()
    expect(b.docs.size).toBe(0)
  },
  60000
)
