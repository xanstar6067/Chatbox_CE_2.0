// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { CharacterChips } from './Characters'

const cards = vi.hoisted(() => [
  { id: 'character-one', name: 'Элиза', hidden: true, messages: [], characterDescription: 'Эльфийка' },
  { id: 'character-two', name: 'Гарри', hidden: true, messages: [], characterDescription: 'Маг' },
])

vi.mock('@/stores/characters', () => ({
  useCharacters: (ids?: string[]) => ({ data: ids ? cards.filter((card) => ids.includes(card.id)) : cards }),
}))
vi.mock('@/stores/chatStore', () => ({
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  getSession: vi.fn(),
  listAllSessionsMeta: vi.fn(),
  updateSession: vi.fn(),
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('./common/AdaptiveModal', () => ({
  AdaptiveModal: ({ opened, children }: { opened: boolean; children: React.ReactNode }) =>
    opened ? <section role="dialog">{children}</section> : null,
}))

beforeAll(() => {
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(cleanup)

function renderChips(ids: string[]) {
  const onChange = vi.fn()
  render(
    <MantineProvider>
      <CharacterChips ids={ids} onChange={onChange} />
    </MantineProvider>
  )
  return onChange
}

describe('character chips on the new chat screen', () => {
  it('detaches a character straight from the chip row', () => {
    const onChange = renderChips(['character-one', 'character-two'])
    expect(screen.getByText('Элиза')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0])
    expect(onChange).toHaveBeenCalledWith(['character-two'])
  })

  it('attaches a character picked in the library modal', () => {
    const onChange = renderChips(['character-one'])
    fireEvent.click(screen.getByRole('button', { name: 'Add characters' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByText('Гарри'))
    expect(onChange).toHaveBeenCalledWith(['character-one', 'character-two'])
  })

  it('offers the library even when nothing is selected yet', () => {
    const onChange = renderChips([])
    fireEvent.click(screen.getByRole('button', { name: 'Add characters' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByText('Элиза'))
    expect(onChange).toHaveBeenCalledWith(['character-one'])
  })
})
