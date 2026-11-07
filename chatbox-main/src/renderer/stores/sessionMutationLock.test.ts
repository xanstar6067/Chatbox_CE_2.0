import { expect, it } from 'vitest'
import { withSessionLocks } from './sessionMutationLock'

it('serializes cloud and local writes to the same chat while allowing other chats to proceed', async () => {
  const events: string[] = []
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const cloud = withSessionLocks(['one'], async () => {
    events.push('cloud')
    await held
  })
  const local = withSessionLocks(['one'], () => {
    events.push('local')
    return Promise.resolve()
  })
  await withSessionLocks(['two'], () => {
    events.push('other')
    return Promise.resolve()
  })
  expect(events).toEqual(['cloud', 'other'])
  release()
  await Promise.all([cloud, local])
  expect(events).toEqual(['cloud', 'other', 'local'])
})

it('releases all locks after a failed bulk mutation', async () => {
  await expect(withSessionLocks(['two', 'one'], () => Promise.reject(new Error('disk failure')))).rejects.toThrow()
  await expect(withSessionLocks(['one', 'two'], () => Promise.resolve('recovered'))).resolves.toBe('recovered')
})
