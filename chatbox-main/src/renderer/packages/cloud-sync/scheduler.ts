export type SyncOutcome = 'idle' | 'changed' | 'waiting' | 'error'

export class SyncScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null
  private watch: AbortController | null = null
  private running: Promise<void> | null = null
  private stopped = false
  private queued = false
  private wakeSince: number | null = null
  private failures = 0
  private idleDelay = 15000

  constructor(
    private options: {
      active(): boolean
      run(): Promise<SyncOutcome>
      wait(signal: AbortSignal): Promise<boolean | null>
    }
  ) {}

  wake(delay = 750) {
    if (this.stopped || !this.options.active()) return
    this.queued = true
    this.wakeSince ??= Date.now()
    if (this.running) return
    this.schedule(Math.min(delay, Math.max(0, 2000 - (Date.now() - this.wakeSince))))
  }

  pause() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.watch?.abort()
    this.watch = null
    this.queued = false
    this.wakeSince = null
  }

  stop() {
    this.stopped = true
    this.pause()
  }

  flush(): Promise<void> {
    if (this.running) return this.running
    if (this.stopped || !this.options.active()) return Promise.resolve()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.queued = false
    this.wakeSince = null
    let outcome: SyncOutcome = 'error'
    this.running = this.options
      .run()
      .then((result) => {
        outcome = result
      })
      .catch(() => {
        outcome = 'error'
      })
      .finally(() => {
        this.running = null
        if (this.stopped || !this.options.active()) return
        if (this.queued) {
          this.wake()
          return
        }
        if (outcome === 'waiting') {
          this.schedule(5000)
          return
        }
        if (outcome === 'error') {
          this.schedule(this.backoff())
          return
        }
        this.failures = 0
        if (outcome === 'changed') this.idleDelay = 15000
        this.startWatch()
      })
    return this.running
  }

  private backoff() {
    return Math.min(60000, 2000 * 2 ** Math.min(this.failures++, 5))
  }

  private schedule(delay: number) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, delay)
  }

  private startWatch() {
    if (this.watch || this.stopped || !this.options.active()) return
    const watch = new AbortController()
    this.watch = watch
    void this.options
      .wait(watch.signal)
      .then((changed) => {
        if (watch.signal.aborted || this.stopped || !this.options.active()) return
        this.watch = null
        if (changed === null) {
          // Compatibility with old servers: small checks back off to two minutes.
          this.schedule(this.idleDelay)
          this.idleDelay = Math.min(120000, this.idleDelay * 2)
        } else if (changed) {
          this.wake(0)
        } else {
          this.startWatch()
        }
      })
      .catch(() => {
        if (watch.signal.aborted || this.stopped || !this.options.active()) return
        this.watch = null
        this.schedule(this.backoff())
      })
  }
}
