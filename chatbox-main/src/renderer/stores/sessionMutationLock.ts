// Cloud application and local edits share this lock so a network response cannot
// replace a conversation that changed while it was downloading.
const tails = new Map<string, Promise<void>>()

export async function withSessionLocks<T>(ids: string[], work: () => Promise<T>): Promise<T> {
  const keys = [...new Set(ids)].sort()
  const previous = keys.map((key) => tails.get(key) ?? Promise.resolve())
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = Promise.all(previous).then(() => gate)
  for (const key of keys) tails.set(key, tail)
  await Promise.all(previous)
  try {
    return await work()
  } finally {
    release()
    for (const key of keys) if (tails.get(key) === tail) tails.delete(key)
  }
}
