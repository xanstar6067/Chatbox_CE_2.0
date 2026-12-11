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

type RemoteSummary = Omit<RemoteRecord, 'value'> & { value?: string | null }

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
  private dirty = new Map<string, number>()
  private mutation = 0
  private fullScan = true
  private legacy = false
  private rejected = new Map<string, string>()
  didTransfer = false
  onTransfer = () => {}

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

  async request<R>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<R> {
    this.cipher ??= await createCipher(this.secret)
    const response = await this.fetcher(`${this.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.cipher.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(45000), ...(signal ? [signal] : [])]),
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

  markDirty(ids: Iterable<string>) {
    for (const id of ids) this.dirty.set(id, ++this.mutation)
  }

  markAllDirty() {
    this.fullScan = true
  }

  /** A held request carries only a revision, and wakes when the server changes. */
  async waitForChanges(signal: AbortSignal): Promise<boolean | null> {
    if (this.legacy) return null
    try {
      const result = await this.request<{ revision: number }>(
        `/v1/watch?revision=${this.state.cursor}`,
        'GET',
        undefined,
        signal
      )
      return result.revision !== this.state.cursor
    } catch (error) {
      if (error instanceof SyncHttpError && error.status === 404) {
        this.legacy = true
        return null
      }
      throw error
    }
  }

  private transfer() {
    this.didTransfer = true
    this.onTransfer()
  }

  private fingerprint(value: T | null): Promise<string> {
    return sha256(canonicalJson(value))
  }

  private async checkpoint() {
    await this.adapter.save(structuredClone(this.state))
  }

  private async cycle() {
    this.cipher ??= await createCipher(this.secret)
    this.didTransfer = false
    // Pull before pushing: an offline device must see tombstones before it can
    // publish its old copy. A cursor advances only after durable local application.
    let more = true
    if (!this.legacy) {
      try {
        const head = await this.request<{ revision: number }>('/v1/head')
        if (!Number.isSafeInteger(head.revision) || head.revision < 0) throw new Error('invalid_snapshot')
        if (head.revision < this.state.cursor) throw new Error('server_state_rollback')
        more = head.revision !== this.state.cursor
      } catch (error) {
        if (!(error instanceof SyncHttpError) || error.status !== 404) throw error
        this.legacy = true
      }
    }
    while (more) {
      this.abort.signal.throwIfAborted()
      const page = await this.request<{ records: RemoteSummary[]; cursor: number; hasMore: boolean }>(
        `/v1/changes?cursor=${this.state.cursor}&metadata=1`
      )
      for (const summary of page.records) {
        let record = summary
        if (
          !/^[A-Za-z0-9_-]{1,160}$/.test(record.id) ||
          !Number.isSafeInteger(record.revision) ||
          record.revision <= 0 ||
          (record.value !== undefined && record.value !== null && typeof record.value !== 'string')
        ) {
          throw new Error('invalid_snapshot')
        }
        const base = Object.hasOwn(this.state.entries, record.id) ? this.state.entries[record.id] : undefined
        if (base && base.revision >= record.revision) continue
        // A streaming local conversation cannot be replaced yet. Check it before
        // fetching a potentially large remote body, so waiting never redownloads it.
        const local = await this.adapter.read(record.id)
        // The index contains no chat bodies. In particular, our own acknowledged
        // uploads never have to be downloaded back just to advance the cursor.
        this.transfer()
        if (record.value === undefined) {
          record = await this.request<RemoteRecord>(`/v1/records/${encodeURIComponent(record.id)}`)
          if (
            record.id !== summary.id ||
            !Number.isSafeInteger(record.revision) ||
            record.revision < summary.revision ||
            (record.value !== null && typeof record.value !== 'string')
          )
            throw new Error('invalid_snapshot')
        }
        if (record.value === undefined) throw new Error('invalid_snapshot')
        const remote = record.value === null ? null : await this.cipher.decrypt<T>(record.id, record.value)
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

    if (this.fullScan) {
      this.markDirty([...(await this.adapter.list()), ...Object.keys(this.state.entries)])
      this.fullScan = false
    }
    const ids = [...this.dirty.keys()]
    let deferred: unknown = null
    for (const id of ids) {
      this.abort.signal.throwIfAborted()
      const mutation = this.dirty.get(id)
      const acknowledge = () => {
        if (this.dirty.get(id) === mutation) this.dirty.delete(id)
      }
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
      if (base?.hash === hash || (!base && local === null)) {
        acknowledge()
        continue
      }
      if (this.rejected.get(id) === hash) {
        deferred = new SyncHttpError(413)
        continue
      }
      this.transfer()
      const value = local === null ? null : await this.cipher.encrypt(id, local)
      try {
        const result = await this.request<{ revision: number }>(`/v1/records/${encodeURIComponent(id)}`, 'PUT', {
          baseRevision: base?.revision ?? 0,
          value,
        })
        this.state.entries = { ...this.state.entries, [id]: { revision: result.revision, hash } }
        await this.checkpoint()
        this.rejected.delete(id)
        acknowledge()
      } catch (error) {
        if (error instanceof SyncHttpError && error.status === 413) {
          this.rejected.set(id, hash)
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
