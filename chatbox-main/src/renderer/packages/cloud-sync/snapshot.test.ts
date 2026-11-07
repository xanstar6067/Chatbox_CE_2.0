import type { Session } from '@shared/types'
import { expect, it } from 'vitest'
import { collectBlobKeys, conflictSnapshot, portableSession, type SessionSnapshot } from './snapshot'

it('preserves independent attachment contents and references in conflict copies', () => {
  const original: SessionSnapshot = {
    version: 1,
    session: {
      id: 'one',
      name: 'Chat',
      assistantAvatarKey: 'picture:avatar',
      messages: [
        {
          id: 'msg',
          role: 'user',
          contentParts: [],
          files: [{ id: 'file', name: 'a.txt', fileType: 'text/plain', storageKey: 'file:one' }],
        },
      ],
    },
    meta: { id: 'one', name: 'Chat', assistantAvatarKey: 'picture:avatar', sortOrder: 10, createdAt: 5 },
    blobs: { 'picture:avatar': 'original avatar', 'file:one': 'original file' },
  }
  const copy = conflictSnapshot(original, 'conflict-123', 'conflict copy')
  expect(copy.session.id).toBe('conflict-123')
  expect(copy.session.assistantAvatarKey).not.toBe('picture:avatar')
  expect(copy.session.assistantAvatarKey).toBe(copy.meta.assistantAvatarKey)
  expect(copy.blobs[copy.session.assistantAvatarKey ?? '']).toBe('original avatar')
  const fileKey = copy.session.messages[0].files?.[0].storageKey ?? ''
  expect(fileKey).not.toBe('file:one')
  expect(copy.blobs[fileKey]).toBe('original file')
  expect(conflictSnapshot(original, 'conflict-123', 'conflict copy')).toEqual(copy)
  expect(original.session.assistantAvatarKey).toBe('picture:avatar')
})

it('collects media from hidden branches and excludes device-only runtime state', () => {
  const session: Session = {
    id: 'one',
    name: 'Chat',
    messages: [
      {
        id: 'msg',
        role: 'user',
        generating: true,
        cancel: () => {},
        contentParts: [],
        files: [
          {
            id: 'file',
            name: 'a.txt',
            fileType: 'text/plain',
            storageKey: 'file:one',
            localPath: '/device/a.txt',
            sessionAttachmentId: 15,
          },
        ],
      },
    ],
    threads: [
      {
        id: 'thread',
        name: 'Old branch',
        createdAt: 1,
        messages: [{ id: 'image', role: 'assistant', contentParts: [{ type: 'image', storageKey: 'picture:branch' }] }],
      },
    ],
  }
  expect([...collectBlobKeys(session)].sort()).toEqual(['file:one', 'picture:branch'])
  const portable = portableSession(session)
  expect(portable.messages[0].generating).toBe(false)
  expect(portable.messages[0].cancel).toBeUndefined()
  expect(portable.messages[0].files?.[0].localPath).toBeUndefined()
  expect(portable.messages[0].files?.[0].sessionAttachmentId).toBeUndefined()
  expect(session.messages[0].files?.[0].localPath).toBe('/device/a.txt')
})
