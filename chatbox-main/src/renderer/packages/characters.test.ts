import type { Session } from '@shared/types'
import { SessionSchema } from '@shared/types/session'
import { describe, expect, it } from 'vitest'
import { characterPrompt, isCharacter } from './characters'
import { conflictSnapshot, portableSession } from './cloud-sync/snapshot'
import { buildContextForSession } from './context-management/context-builder'

const card: Session = {
  id: 'character-one',
  name: 'Элиза',
  hidden: true,
  messages: [],
  characterDescription: 'CARD_ONLY',
  picUrl: 'data:image/jpeg;base64,abc',
}

describe('character references', () => {
  it('keeps reference data out of history before and after compaction', () => {
    const chat: Session = {
      id: 'chat',
      name: 'Story',
      characterIds: [card.id],
      messages: [
        { id: 'a', role: 'user', contentParts: [{ type: 'text', text: 'Before' }] },
        { id: 'b', role: 'assistant', isSummary: true, contentParts: [{ type: 'text', text: 'Injured' }] },
        { id: 'c', role: 'user', contentParts: [{ type: 'text', text: 'Next' }] },
      ],
    }
    const before = JSON.stringify(chat)
    const prompt = characterPrompt([card, chat])
    expect(prompt).toContain('CARD_ONLY')
    expect(prompt).not.toContain('data:image')
    expect(characterPrompt([])).toBe('')
    expect(JSON.stringify(buildContextForSession(chat))).not.toContain('CARD_ONLY')
    expect(JSON.stringify(chat)).toBe(before)
    expect(SessionSchema.parse(portableSession(chat)).characterIds).toEqual([card.id])
    chat.compactionPoints = [{ boundaryMessageId: 'a', summaryMessageId: 'b', createdAt: 1 }]
    const context = JSON.stringify(buildContextForSession(chat))
    expect(context).toContain('Injured')
    expect(context).not.toContain('CARD_ONLY')
    expect(characterPrompt([card])).toBe(prompt)
  })

  it('preserves hidden records and conflict copies in the v1 snapshot format', () => {
    const session = SessionSchema.parse(portableSession(card))
    expect(isCharacter(session)).toBe(true)
    expect(isCharacter({ ...session, hidden: false })).toBe(false)
    expect(isCharacter({ ...session, id: 'ordinary' })).toBe(false)
    const meta = { id: card.id, name: card.name, hidden: true, createdAt: 1, sortOrder: 1 }
    const copy = conflictSnapshot({ version: 1, session, meta, blobs: {} }, 'conflict-abc', 'copy')
    expect(isCharacter(copy.session)).toBe(true)
    expect(copy.meta.hidden).toBe(true)
    expect(copy.session.characterDescription).toBe('CARD_ONLY')
  })
})
