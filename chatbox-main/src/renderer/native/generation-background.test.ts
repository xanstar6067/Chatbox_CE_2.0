import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getPlatform, begin, end } = vi.hoisted(() => ({
  getPlatform: vi.fn(),
  begin: vi.fn(),
  end: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform },
  registerPlugin: () => ({ begin, end }),
}))

import { withBackgroundGeneration } from './generation-background'

describe('withBackgroundGeneration', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    getPlatform.mockReturnValue('android')
    begin.mockResolvedValue({ id: 'request-1' })
    end.mockResolvedValue(undefined)
  })

  it.each(['web', 'ios'])('leaves %s generation unchanged', async (platform) => {
    getPlatform.mockReturnValue(platform)
    await expect(withBackgroundGeneration(async () => 'answer')).resolves.toBe('answer')
    expect(begin).not.toHaveBeenCalled()
    expect(end).not.toHaveBeenCalled()
  })

  it('protects preparation, streaming and final persistence until the operation settles', async () => {
    let complete!: (value: string) => void
    const generate = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          complete = resolve
        })
    )
    const result = withBackgroundGeneration(generate)
    await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce())
    expect(begin).toHaveBeenCalledOnce()
    expect(end).not.toHaveBeenCalled()
    complete('saved answer')
    await expect(result).resolves.toBe('saved answer')
    expect(end).toHaveBeenCalledWith({ id: 'request-1' })
  })

  it.each([new Error('network failed'), new DOMException('Cancelled', 'AbortError')])(
    'releases protection after failure or cancellation: %s',
    async (error) => {
      await expect(withBackgroundGeneration(() => Promise.reject(error))).rejects.toBe(error)
      expect(end).toHaveBeenCalledWith({ id: 'request-1' })
    }
  )

  it('does not fail the request if Android denies background protection', async () => {
    begin.mockRejectedValue(new Error('Background start denied'))
    await expect(withBackgroundGeneration(async () => 'answer')).resolves.toBe('answer')
    expect(end).not.toHaveBeenCalled()
  })

  it('preserves the generation result if releasing protection fails', async () => {
    end.mockRejectedValue(new Error('Bridge disconnected'))
    await expect(withBackgroundGeneration(async () => 'answer')).resolves.toBe('answer')
  })

  it('releases concurrent requests independently', async () => {
    begin.mockResolvedValueOnce({ id: 'first' }).mockResolvedValueOnce({ id: 'second' })
    let complete!: () => void
    const first = withBackgroundGeneration(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve
        })
    )
    await vi.waitFor(() => expect(begin).toHaveBeenCalledOnce())
    await withBackgroundGeneration(async () => 'second answer')
    expect(end.mock.calls).toEqual([[{ id: 'second' }]])
    complete()
    await first
    expect(end.mock.calls).toEqual([[{ id: 'second' }], [{ id: 'first' }]])
  })
})
