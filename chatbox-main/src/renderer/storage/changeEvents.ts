type Change = { type: 'session' | 'blob'; key: string } | { type: 'all' }
const listeners = new Set<(change: Change) => void>()

export function notifyStorageChange(change: Change) {
  for (const listener of listeners) listener(change)
}

export function subscribeStorageChanges(listener: (change: Change) => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function notifyStoreKey(key: string) {
  if (key.startsWith('session:')) notifyStorageChange({ type: 'session', key: key.slice(8) })
}
