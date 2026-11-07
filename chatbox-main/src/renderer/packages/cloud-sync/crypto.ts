const encoder = new TextEncoder()

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  }
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
}

export function createSyncKey(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(32)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

export function parseSyncKey(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('invalid_key')
  const bytes = fromBase64(`${value.replaceAll('-', '+').replaceAll('_', '/')}=`)
  if (bytes.length !== 32 || toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').slice(0, 43) !== value) {
    throw new Error('invalid_key')
  }
  return bytes
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function createCipher(secret: string) {
  const key = await crypto.subtle.importKey('raw', parseSyncKey(secret), 'AES-GCM', false, ['encrypt', 'decrypt'])
  // Domain-separated bearer credential; the encryption key never leaves the device.
  const token = await sha256(`chatbox-sync-auth-v1:${secret}`)
  return {
    token,
    async encrypt(id: string, value: unknown): Promise<string> {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(`chatbox-sync-v1:${id}`) },
        key,
        encoder.encode(JSON.stringify(value))
      )
      const combined = new Uint8Array(iv.length + ciphertext.byteLength)
      combined.set(iv)
      combined.set(new Uint8Array(ciphertext), iv.length)
      return `v1.${toBase64(combined)}`
    },
    async decrypt<T>(id: string, value: string): Promise<T> {
      if (!value.startsWith('v1.')) throw new Error('unsupported_encryption')
      const bytes = fromBase64(value.slice(3))
      const plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: encoder.encode(`chatbox-sync-v1:${id}`) },
        key,
        bytes.slice(12)
      )
      return JSON.parse(new TextDecoder().decode(plaintext)) as T
    },
  }
}

/** Stable fingerprints, independent of property insertion order and runtime callbacks. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, item[key]])
      )
    }
    return item
  })
}
