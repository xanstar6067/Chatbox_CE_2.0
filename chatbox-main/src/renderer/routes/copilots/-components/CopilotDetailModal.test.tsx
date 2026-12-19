// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { CopilotDetail } from '@shared/types'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { CopilotDetailModal } from './CopilotDetailModal'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'ru' } }),
}))
vi.mock('@/hooks/useCopilots', () => ({ useMyCopilots: () => ({ addOrUpdate: vi.fn() }) }))
vi.mock('@/hooks/useBlob', () => ({ useFetchBlob: () => vi.fn() }))
vi.mock('@/components/Image', () => ({ ImageInStorage: () => null }))
vi.mock('react-photoswipe-gallery', () => ({ Gallery: () => null, Item: () => null }))
vi.mock('@/components/Characters', () => ({
  CharacterPicker: ({ onChange }: { onChange: (ids: string[]) => void }) => (
    <button type="button" onClick={() => onChange(['character-one'])}>
      Pick characters
    </button>
  ),
}))
vi.mock('@/components/common/AdaptiveModal', () => ({
  AdaptiveModal: ({ opened, children }: { opened: boolean; children: React.ReactNode }) =>
    opened ? <section role="dialog">{children}</section> : null,
}))

const copilot = { id: 'storyteller', name: 'Рассказчик', prompt: 'Ты ведущий' } as CopilotDetail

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

function renderModal() {
  const onUse = vi.fn()
  render(
    <MantineProvider>
      <CopilotDetailModal opened onClose={() => {}} type="local" copilot={copilot} onUse={onUse} />
    </MantineProvider>
  )
  return onUse
}

describe('choosing characters in the copilot card', () => {
  it('carries the picked characters into the new chat', () => {
    const onUse = renderModal()
    fireEvent.click(screen.getByRole('button', { name: 'Pick characters' }))
    fireEvent.click(screen.getByRole('button', { name: 'Use this Copilot' }))
    expect(onUse).toHaveBeenCalledWith(copilot, ['character-one'])
  })

  it('starts the copilot without characters when none were picked', () => {
    const onUse = renderModal()
    fireEvent.click(screen.getByRole('button', { name: 'Use this Copilot' }))
    expect(onUse).toHaveBeenCalledWith(copilot, [])
  })
})
