import { expect, it, vi } from 'vitest'
import { subscribeStorageChanges } from './changeEvents'
import { observeSessionMetaStorage } from './observeSessionMetaStorage'
import type { SessionMetaStorage } from './SessionMetaStorage'

it('notifies sync when ordering or stars change and remains quiet on reads and failed writes', async () => {
  const record = { id: 'chat', name: 'Chat', sortOrder: 10, createdAt: 1 }
  const source: SessionMetaStorage = {
    initialize: () => Promise.resolve(),
    create: () => Promise.resolve(),
    createMany: () => Promise.resolve(),
    update: vi.fn(() => Promise.resolve(record)),
    getById: () => Promise.resolve(record),
    delete: () => Promise.resolve(),
    deleteMany: () => Promise.resolve(),
    getAll: () => Promise.resolve([record]),
    getPage: () => Promise.resolve({ items: [record], total: 1, nextCursor: null }),
    getTotal: () => Promise.resolve(1),
    clear: () => Promise.resolve(),
  }
  const events = vi.fn()
  const unsubscribe = subscribeStorageChanges(events)
  try {
    const observed = observeSessionMetaStorage(source)
    await observed.getById('chat')
    await observed.getAll()
    expect(events).not.toHaveBeenCalled()
    await observed.update('chat', { sortOrder: 5 })
    expect(events).toHaveBeenCalledExactlyOnceWith({ type: 'session', key: 'chat' })
    events.mockClear()
    vi.mocked(source.update).mockRejectedValueOnce(new Error('disk failure'))
    await expect(observed.update('chat', { starred: true })).rejects.toThrow('disk failure')
    expect(events).not.toHaveBeenCalled()
    await observed.clear()
    expect(events).toHaveBeenCalledExactlyOnceWith({ type: 'all' })
  } finally {
    unsubscribe()
  }
})
