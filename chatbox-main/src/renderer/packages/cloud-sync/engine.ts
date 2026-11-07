import { canonicalJson, createCipher, sha256 } from './crypto'

export interface SyncState {
  cursor: number
  entries: Record<string, { revision: number; hash: string }>
}

export interface SyncAdapter<T> {
  list(): Promise<string[]>
  read(id: string): Promise<T | null>
  apply(id: string, value: T | null, expected: T | null): Promise<void>
  preserve(id: string, value: T): Promise<void>
  save(state: SyncState): Promise<void>
}

export interface RemoteRecord {
  id: string
  revision: number
  value: string | null
}

export class SyncHttpError extends Error {
  constructor(public status: number) {
    super(`sync_http_${status}`)
  }
}

export function normalizeServerUrl(value: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('https_required')
  }
  return url.origin
}

export class SyncEngine<T> {
  private cipher: Awaited<ReturnType<typeof createCipher>> | null = null
  private running: Promise<void> | null = null
  private abort = new AbortController()

  constructor(
    private url: string,
    private secret: string,
    public state: SyncState,
    private adapter: SyncAdapter<T>,
    private fetcher: typeof fetch = globalThis.fetch.bind(globalThis)
  ) {
    this.url = normalizeServerUrl(url)
  }

  stop() {
    this.abort.abort()
  }

  async request<R>(path: string, method = 'GET', body?: unknown): Promise<R> {
    this.cipher ??= await createCipher(this.secret)
    const response = await this.fetcher(`${this.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.cipher.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(45000)]),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    })
    if (!response.ok) throw new SyncHttpError(response.status)
    return response.json() as Promise<R>
  }

  sync(): Promise<void> {
    this.running ??= this.cycle().finally(() => {
      this.running = null
    })
    return this.running
  }

  private fingerprint(value: T | null): Promise<string> {
    return sha256(canonicalJson(value))
  }

  private async checkpoint() {
    await this.adapter.save(structuredClone(this.state))
  }

  private async cycle() {
    this.cipher ??= await createCipher(this.secret)
    // Pull before pushing: an offline device must see tombstones before it can
    // publish its old copy. A cursor advances only after durable local application.
    let more = true
    while (more) {
      this.abort.signal.throwIfAborted()
      const page = await this.request<{ records: RemoteRecord[]; cursor: number; hasMore: boolean }>(
        `/v1/changes?cursor=${this.state.cursor}`
      )
      for (const record of page.records) {
        if (
          !/^[A-Za-z0-9_-]{1,160}$/.test(record.id) ||
          !Number.isSafeInteger(record.revision) ||
          record.revision <= 0 ||
          (record.value !== null && typeof record.value !== 'string')
        ) {
          throw new Error('invalid_snapshot')
        }
        const base = Object.hasOwn(this.state.entries, record.id) ? this.state.entries[record.id] : undefined
        if (base && base.revision >= record.revision) continue
        const remote = record.value === null ? null : await this.cipher.decrypt<T>(record.id, record.value)
        const local = await this.adapter.read(record.id)
        const localHash = await this.fingerprint(local)
        const remoteHash = await this.fingerprint(remote)
        if (localHash !== remoteHash) {
          const changedLocally = base ? localHash !== base.hash : local !== null
          if (changedLocally && local !== null) {
            // Deterministic ID makes retry/restart after saving the conflict safe.
            const conflictId = `conflict-${await sha256(`${record.id}:${record.revision}:${localHash}`)}`
            await this.adapter.preserve(conflictId, local)
          }
          await this.adapter.apply(record.id, remote, local)
        }
        this.state.entries = { ...this.state.entries, [record.id]: { revision: record.revision, hash: remoteHash } }
        // Keep per-record progress if a later record fails or the app is closed.
        await this.checkpoint()
      }
      if (this.state.cursor !== page.cursor) {
        this.state.cursor = page.cursor
        await this.checkpoint()
      }
      more = page.hasMore
    }

    const ids = new Set([...(await this.adapter.list()), ...Object.keys(this.state.entries)])
    let deferred: unknown = null
    for (const id of ids) {
      this.abort.signal.throwIfAborted()
      let local: T | null
      try {
        local = await this.adapter.read(id)
      } catch (error) {
        if (error instanceof Error && error.message === 'generation_in_progress') {
          deferred ??= error
          continue
        }
        throw error
      }
      const hash = await this.fingerprint(local)
      const base = Object.hasOwn(this.state.entries, id) ? this.state.entries[id] : undefined
      if (base?.hash === hash || (!base && local === null)) continue
      const value = local === null ? null : await this.cipher.encrypt(id, local)
      try {
        const result = await this.request<{ revision: number }>(`/v1/records/${encodeURIComponent(id)}`, 'PUT', {
          baseRevision: base?.revision ?? 0,
          value,
        })
        this.state.entries = { ...this.state.entries, [id]: { revision: result.revision, hash } }
        await this.checkpoint()
      } catch (error) {
        if (error instanceof SyncHttpError && error.status === 413) {
          deferred = error
          continue
        }
        if (error instanceof SyncHttpError && error.status === 409) {
          // Another device wrote after our pull; next cycle reconciles both copies.
          throw new Error('retry_conflict')
        }
        throw error
      }
    }
    if (deferred) throw deferred
  }
}
