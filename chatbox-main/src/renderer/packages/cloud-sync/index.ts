import { App } from '@capacitor/app'
import { SessionMetaRecordSchema, SessionSchema } from '@shared/types/session'
import { useSyncExternalStore } from 'react'
import i18n from '@/i18n'
import platform from '@/platform'
import storage from '@/storage'
import { subscribeStorageChanges } from '@/storage/changeEvents'
import { StorageKeyGenerator } from '@/storage/StoreStorage'
import { applySyncedSession, getMetaStorage, getSession } from '@/stores/chatStore'
import { getSessionMeta } from '@/stores/sessionHelpers'
import { createSyncKey, parseSyncKey, sha256 } from './crypto'
import { normalizeServerUrl, type SyncAdapter, SyncEngine, SyncHttpError, type SyncState } from './engine'
import { type SyncOutcome, SyncScheduler } from './scheduler'
import { collectBlobKeys, conflictSnapshot, isGenerating, portableSession, type SessionSnapshot } from './snapshot'

export const DEFAULT_SYNC_URL = 'https://chatbox.5-255-122-39.sslip.io:10443'
const SETTINGS_KEY = 'cloud-sync-settings-v1'
const STATE_KEY = 'cloud-sync-state-v1'
type Connection = { url: string; key: string }
type Status = 'disabled' | 'idle' | 'syncing' | 'offline' | 'waiting' | 'error'
type View = { connection: Connection | null; status: Status; lastSync: number | null; error: string | null }
let view: View = { connection: null, status: 'disabled', lastSync: null, error: null }
const listeners = new Set<() => void>()
let engine: SyncEngine<SessionSnapshot> | null = null
let initialized: Promise<void> | null = null
let activeSync: Promise<SyncOutcome> | null = null
let configuring = false
let scheduler: SyncScheduler | null = null
const mediaOwners = new Map<string, Set<string>>()
const sessionMedia = new Map<string, Set<string>>()

function trackMedia(id: string, keys: Set<string>) {
  for (const key of sessionMedia.get(id) ?? []) {
    const owners = mediaOwners.get(key)
    owners?.delete(id)
    if (!owners?.size) mediaOwners.delete(key)
  }
  if (keys.size) sessionMedia.set(id, keys)
  else sessionMedia.delete(id)
  for (const key of keys) {
    const owners = mediaOwners.get(key) ?? new Set<string>()
    owners.add(id)
    mediaOwners.set(key, owners)
  }
}

function update(patch: Partial<View>) {
  view = { ...view, ...patch }
  for (const listener of listeners) listener()
}

export function useCloudSync() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => view
  )
}

async function readSession(id: string): Promise<SessionSnapshot | null> {
  // Use the app cache, which also knows about a response currently streaming.
  const session = await getSession(id)
  if (!session) {
    trackMedia(id, new Set())
    return null
  }
  if (isGenerating(session)) throw new Error('generation_in_progress')
  const meta = (await (await getMetaStorage()).getById(id)) ?? {
    ...getSessionMeta(session),
    sortOrder: 0,
    createdAt: 0,
  }
  const portable = portableSession(session)
  const blobs: Record<string, string> = {}
  const keys = collectBlobKeys(portable)
  trackMedia(id, keys)
  for (const key of keys) {
    const value = await storage.getBlob(key)
    if (value !== null) blobs[key] = value
  }
  return { version: 1, session: portable, meta, blobs }
}

function validateSnapshot(id: string, value: SessionSnapshot): SessionSnapshot {
  if (
    value.version !== 1 ||
    value.session?.id !== id ||
    value.meta?.id !== id ||
    !value.blobs ||
    typeof value.blobs !== 'object' ||
    Array.isArray(value.blobs)
  )
    throw new Error('invalid_snapshot')
  // Validate without stripping fields from a newer compatible client.
  SessionSchema.parse(value.session)
  SessionMetaRecordSchema.parse(value.meta)
  const allowed = collectBlobKeys(value.session)
  for (const [key, blob] of Object.entries(value.blobs)) {
    if (!allowed.has(key) || typeof blob !== 'string') throw new Error('invalid_snapshot')
  }
  return value
}

async function makeEngine(connection: Connection) {
  const scope = await sha256(`${connection.url}:${connection.key}`)
  const saved = await storage.getItem<{ scope: string; state: SyncState } | null>(STATE_KEY, null)
  const adapter: SyncAdapter<SessionSnapshot> = {
    async list() {
      return (await storage.getAllKeys()).filter((key) => key.startsWith('session:')).map((key) => key.slice(8))
    },
    read: readSession,
    async apply(id, raw, expected) {
      const value = raw && validateSnapshot(id, raw)
      await applySyncedSession(id, value, expected)
    },
    async preserve(id, original) {
      if (await platform.getStoreValue(StorageKeyGenerator.session(id))) return
      const copy = conflictSnapshot(original, id, i18n.t('Sync conflict copy'))
      await applySyncedSession(id, copy, null)
    },
    async save(state) {
      await storage.setItemNow(STATE_KEY, { scope, state })
    },
  }
  return new SyncEngine(
    connection.url,
    connection.key,
    saved?.scope === scope ? saved.state : { cursor: 0, entries: {} },
    adapter
  )
}

function errorCode(error: unknown): string {
  if (error instanceof SyncHttpError) return error.message
  const code = error instanceof Error ? error.message : ''
  return ['invalid_key', 'https_required', 'invalid_snapshot', 'server_state_rollback'].includes(code)
    ? code
    : 'connection_failed'
}

function performSync(): Promise<SyncOutcome> {
  if (!engine || configuring) return Promise.resolve('idle')
  if (activeSync) return activeSync
  const current = engine
  activeSync = (async () => {
    try {
      await current.sync()
      if (engine === current)
        update({
          status: 'idle',
          lastSync: current.didTransfer || !view.lastSync ? Date.now() : view.lastSync,
          error: null,
        })
      return current.didTransfer ? 'changed' : 'idle'
    } catch (error) {
      if (engine !== current) return 'idle'
      const waiting =
        error instanceof Error &&
        ['generation_in_progress', 'local_changed_during_sync', 'retry_conflict'].includes(error.message)
      update({
        status: waiting ? 'waiting' : navigator.onLine === false ? 'offline' : 'error',
        error: waiting ? null : errorCode(error),
      })
      return waiting ? 'waiting' : 'error'
    }
  })().finally(() => {
    activeSync = null
  })
  return activeSync
}

function activate(candidate: SyncEngine<SessionSnapshot>) {
  engine = candidate
  candidate.onTransfer = () => {
    if (engine === candidate) update({ status: 'syncing', error: null })
  }
  scheduler = new SyncScheduler({
    active: () =>
      engine === candidate && !configuring && document.visibilityState === 'visible' && navigator.onLine !== false,
    run: performSync,
    wait: (signal) => candidate.waitForChanges(signal),
  })
}

export function syncNow(): Promise<void> {
  if (!engine || configuring || !scheduler) return Promise.resolve()
  if (navigator.onLine === false) {
    update({ status: 'offline', error: null })
    return Promise.resolve()
  }
  update({ status: 'syncing', error: null })
  return scheduler.flush()
}

export async function connectCloud(url: string, key?: string): Promise<void> {
  if (configuring) return
  configuring = true
  try {
    const connection = { url: normalizeServerUrl(url.trim()), key: key?.trim() || createSyncKey() }
    parseSyncKey(connection.key)
    const candidate = await makeEngine(connection)
    // Linking with a mistyped key must never silently create an empty cloud.
    await candidate.request('/v1/vault', key ? 'GET' : 'POST')
    scheduler?.stop()
    engine?.stop()
    await activeSync
    await storage.setItemNow(SETTINGS_KEY, connection)
    activate(candidate)
    update({ connection, status: 'idle', error: null, lastSync: null })
  } finally {
    configuring = false
  }
  // Creation/linking finishes independently of the initial history upload.
  void scheduler?.flush()
}

export async function disconnectCloud(): Promise<void> {
  configuring = true
  try {
    const previous = engine
    scheduler?.stop()
    scheduler = null
    engine = null
    previous?.stop()
    await activeSync
    await storage.removeItem(SETTINGS_KEY)
    update({ connection: null, status: 'disabled', error: null, lastSync: null })
  } finally {
    configuring = false
  }
}

export function cloudErrorText(code: string): string {
  const messages: Record<string, string> = {
    invalid_key: 'Cloud sync key is invalid',
    https_required: 'Cloud sync requires an HTTPS server address',
    sync_http_404: 'Cloud space not found. Check the server address and sync key.',
    sync_http_401: 'Cloud access denied. Check the sync key.',
    sync_http_413: 'This conversation is too large for cloud sync (32 MB encrypted).',
    sync_http_429: 'Cloud sync is busy. It will retry automatically.',
    sync_http_507: 'Cloud storage is full. Contact your server administrator.',
    invalid_snapshot: 'Cloud data could not be verified. Local chats are preserved.',
    server_state_rollback: 'Cloud data could not be verified. Local chats are preserved.',
  }
  return i18n.t(messages[code] ?? 'Cloud connection failed. Local changes will retry automatically.')
}

export function initCloudSync(): Promise<void> {
  initialized ??= (async () => {
    try {
      const connection = await storage.getItem<Connection | null>(SETTINGS_KEY, null)
      if (connection) {
        activate(await makeEngine(connection))
        update({ connection, status: 'idle' })
        void scheduler?.flush()
      }
    } catch {
      update({ status: 'error', error: 'connection_failed' })
    }
    subscribeStorageChanges((change) => {
      if (!engine) return
      if (change.type === 'all') engine.markAllDirty()
      else if (change.type === 'session') engine.markDirty([change.key])
      else {
        const owners = mediaOwners.get(change.key)
        if (!owners?.size) return
        engine.markDirty(owners)
      }
      scheduler?.wake()
    })
    window.addEventListener('online', () => scheduler?.wake(0))
    window.addEventListener('offline', () => {
      scheduler?.pause()
      if (engine) update({ status: 'offline' })
    })
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') scheduler?.wake(0)
      else scheduler?.pause()
    })
    if (platform.type === 'mobile') {
      await App.addListener('appStateChange', ({ isActive }) => {
        if (isActive) scheduler?.wake(0)
        else scheduler?.pause()
      })
    }
  })()
  return initialized
}
