import type { Session, SessionMetaRecord } from '@shared/types'
import { canonicalJson } from './crypto'

export interface SessionSnapshot {
  version: 1
  session: Session
  meta: SessionMetaRecord
  blobs: Record<string, string>
}

/** Runtime generation handles and device paths have no meaning on another device. */
export function portableSession(session: Session): Session {
  return JSON.parse(
    JSON.stringify(session, (key, value) => {
      if (
        [
          'cancel',
          'localPath',
          'sessionAttachmentId',
          'sessionAttachmentIndexStatus',
          'sessionAttachmentStatus',
          'sessionAttachmentIndexingStage',
          'sessionAttachmentChunkCount',
          'sessionAttachmentTotalChunks',
          'sessionAttachmentEmbeddedChunks',
        ].includes(key)
      )
        return undefined
      if (key === 'generating') return false
      return value
    })
  ) as Session
}

export function sameSession(a: Session | null, b: Session | null): boolean {
  return canonicalJson(a && portableSession(a)) === canonicalJson(b && portableSession(b))
}

export function isGenerating(session: Session): boolean {
  return (
    session.messages.some((message) => message.generating) ||
    !!session.threads?.some((thread) => thread.messages.some((message) => message.generating))
  )
}

/** Include attachments in threads/forks as well as the visible message list. */
export function collectBlobKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (typeof value === 'string' && /^(picture:|video:|file:|link:|parseUrl-|parseFile-)/.test(value)) {
    keys.add(value)
  } else if (Array.isArray(value)) {
    for (const item of value) collectBlobKeys(item, keys)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectBlobKeys(item, keys)
  }
  return keys
}

/** A conflict copy must retain its own media even if the remote version uses
 * the same storage keys for different attachment contents. */
export function conflictSnapshot(original: SessionSnapshot, id: string, suffix: string): SessionSnapshot {
  const names = new Map(
    Object.keys(original.blobs)
      .sort()
      .map((key, index) => [key, `${key.slice(0, key.indexOf(':') + 1) || 'file:'}${id}-${index}`])
  )
  const replaceReferences = <T>(value: T): T =>
    JSON.parse(
      JSON.stringify(value, (_key, item) => (typeof item === 'string' ? (names.get(item) ?? item) : item))
    ) as T
  const name = `${original.session.name} (${suffix})`
  return {
    version: 1,
    session: { ...replaceReferences(original.session), id, name },
    meta: { ...replaceReferences(original.meta), id, name },
    blobs: Object.fromEntries(Object.entries(original.blobs).map(([key, value]) => [names.get(key) ?? key, value])),
  }
}
