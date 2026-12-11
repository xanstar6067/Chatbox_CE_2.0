import { afterEach, expect, it, vi } from 'vitest'
import { type SyncOutcome, SyncScheduler } from './scheduler'

afterEach(() => {
  vi.useRealTimers()
})

function setup(outcome: SyncOutcome = 'idle') {
  let active = true
  const run = vi.fn(() => Promise.resolve(outcome))
  let notify = (_changed: boolean | null) => {}
  const wait = vi.fn(
    (signal: AbortSignal) =>
      new Promise<boolean | null>((resolve, reject) => {
        notify = resolve
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
  )
  const scheduler = new SyncScheduler({ active: () => active, run, wait })
  return {
    run,
    wait,
    scheduler,
    notify: (value: boolean | null) => notify(value),
    inactive: () => {
      active = false
    },
  }
}

it('holds one notification request instead of repeatedly running synchronization while idle', async () => {
  vi.useFakeTimers()
  const s = setup()
  await s.scheduler.flush()
  await vi.advanceTimersByTimeAsync(60000)
  expect(s.run).toHaveBeenCalledTimes(1)
  expect(s.wait).toHaveBeenCalledTimes(1)
  s.notify(false)
  await vi.advanceTimersByTimeAsync(60000)
  expect(s.run).toHaveBeenCalledTimes(1)
  expect(s.wait).toHaveBeenCalledTimes(2)
  s.scheduler.stop()
})

it('wakes on a remote revision and coalesces bursts of local edits', async () => {
  vi.useFakeTimers()
  const s = setup()
  await s.scheduler.flush()
  s.notify(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(s.run).toHaveBeenCalledTimes(2)
  for (let i = 0; i < 10; i++) {
    s.scheduler.wake()
    await vi.advanceTimersByTimeAsync(100)
  }
  expect(s.run).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(750)
  expect(s.run).toHaveBeenCalledTimes(3)
  s.scheduler.stop()
})

it('pauses notifications and scheduled work when the app is hidden', async () => {
  vi.useFakeTimers()
  const s = setup()
  await s.scheduler.flush()
  const signal = s.wait.mock.calls[0][0]
  s.scheduler.wake()
  s.inactive()
  s.scheduler.pause()
  expect(signal.aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(120000)
  expect(s.run).toHaveBeenCalledTimes(1)
  s.scheduler.stop()
})

it('backs off old-server checks instead of polling every five seconds', async () => {
  vi.useFakeTimers()
  const s = setup()
  await s.scheduler.flush()
  s.notify(null)
  await vi.advanceTimersByTimeAsync(14999)
  expect(s.run).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(s.run).toHaveBeenCalledTimes(2)
  s.notify(null)
  await vi.advanceTimersByTimeAsync(29999)
  expect(s.run).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(s.run).toHaveBeenCalledTimes(3)
  s.scheduler.stop()
})
