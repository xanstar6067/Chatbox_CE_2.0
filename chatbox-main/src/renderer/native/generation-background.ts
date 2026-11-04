import { Capacitor, registerPlugin } from '@capacitor/core'

const GenerationBackground = registerPlugin<{
  begin(): Promise<{ id: string }>
  end(options: { id: string }): Promise<void>
}>('GenerationBackground')

export async function withBackgroundGeneration<T>(generate: () => Promise<T>): Promise<T> {
  if (Capacitor.getPlatform() !== 'android') return generate()

  let request: { id: string } | undefined
  try {
    // Start before preparing the request, while the activity is still visible.
    request = await GenerationBackground.begin()
  } catch (error) {
    console.warn('Background generation protection unavailable', error)
  }

  try {
    return await generate()
  } finally {
    if (request) {
      await GenerationBackground.end(request).catch((error) => {
        console.warn('Failed to release background generation protection', error)
      })
    }
  }
}
