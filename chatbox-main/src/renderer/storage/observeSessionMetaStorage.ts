import { notifyStorageChange } from './changeEvents'
import type { SessionMetaStorage } from './SessionMetaStorage'

/** The native and web indexes notify sync only after a successful durable write. */
export function observeSessionMetaStorage(source: SessionMetaStorage): SessionMetaStorage {
  const changed = (id: string) => notifyStorageChange({ type: 'session', key: id })
  return {
    initialize: () => source.initialize(),
    getById: (id) => source.getById(id),
    getAll: () => source.getAll(),
    getPage: (cursor, limit) => source.getPage(cursor, limit),
    getTotal: () => source.getTotal(),
    async create(record) {
      await source.create(record)
      changed(record.id)
    },
    async createMany(records) {
      await source.createMany(records)
      for (const record of records) changed(record.id)
    },
    async update(id, updates) {
      const record = await source.update(id, updates)
      if (record) changed(id)
      return record
    },
    async delete(id) {
      await source.delete(id)
      changed(id)
    },
    async deleteMany(ids) {
      await source.deleteMany(ids)
      for (const id of ids) changed(id)
    },
    async clear() {
      await source.clear()
      notifyStorageChange({ type: 'all' })
    },
  }
}
