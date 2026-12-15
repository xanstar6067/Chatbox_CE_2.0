// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { getChatboxAIModelList, getModelManifest } from '@/packages/remote'
import useChatboxAIModels from './useChatboxAIModels'

const { settings, setProviderSettings } = vi.hoisted(() => ({
  settings: { licenseKey: 'test-license' },
  setProviderSettings: vi.fn(),
}))

vi.mock('@/packages/remote', () => ({ getChatboxAIModelList: vi.fn(), getModelManifest: vi.fn() }))
vi.mock('@/variables', () => ({ IS_ANDROID_FORK_BUILD: true }))
vi.mock('@/stores/settingsStore', () => ({
  settingsStore: { getState: () => settings },
  useSettingsStore: (select: (state: typeof settings) => unknown) => select(settings),
  useLanguage: () => 'en',
  useProviderSettings: () => ({ providerSettings: { excludedModels: ['hidden'] }, setProviderSettings }),
}))

function renderCatalog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderHook(useChatboxAIModels, {
    wrapper: ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
}

afterEach(() => {
  cleanup()
  settings.licenseKey = 'test-license'
  vi.resetAllMocks()
})

it('keeps catalog order in settings and applies access and exclusions in the model picker', async () => {
  vi.mocked(getChatboxAIModelList).mockResolvedValue({
    license: { plan: 'free' },
    groups: [
      { id: 'advanced', modelIds: ['advanced', 'basic'] },
      { id: 'basic', modelIds: ['missing', 'basic', 'blocked', 'hidden', 'basic'] },
    ],
    models: {
      basic: { modelId: 'basic', modelName: 'Basic model', apiStyle: 'openai-responses', access: { available: true } },
      advanced: { modelId: 'advanced', modelName: 'Advanced model', access: { available: true } },
      blocked: { modelId: 'blocked', modelName: 'Unavailable model', access: { available: false } },
      hidden: { modelId: 'hidden', modelName: 'Hidden model', access: { available: true } },
    },
    imageModels: [{ modelId: 'image', modelName: 'Image model' }],
  })

  const { result } = renderCatalog()
  await waitFor(() => expect(result.current.isSuccess).toBe(true))

  expect(result.current.allChatboxAIModels.map((model) => model.modelId)).toEqual([
    'advanced',
    'basic',
    'blocked',
    'hidden',
  ])
  expect(result.current.selectableChatboxAIModels).toMatchObject([{ modelId: 'basic', apiStyle: 'openai-responses' }])
  expect(result.current.chatboxAIModelAccess).toEqual(
    new Map([
      ['advanced', { selectable: false, label: 'Requires Pro' }],
      ['basic', { selectable: true, label: 'Free' }],
      ['blocked', { selectable: false, label: 'Unavailable' }],
      ['hidden', { selectable: true, label: 'Free' }],
    ])
  )
  expect(result.current.chatboxAIImageModels).toMatchObject([{ modelId: 'image', type: 'image' }])
  expect(getChatboxAIModelList).toHaveBeenCalledWith({ language: 'en', licenseKey: 'test-license' }, expect.anything())
  expect(getModelManifest).not.toHaveBeenCalled()
  expect(setProviderSettings).toHaveBeenCalledWith({ models: result.current.allChatboxAIModels })
})

it('replaces access when switching between Pro, Lite trial and expired trial keys', async () => {
  const now = Date.now()
  const activeTrial = {
    startsAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  }
  const expiredTrial = { ...activeTrial, expiresAt: new Date(now - 1000).toISOString() }
  vi.mocked(getChatboxAIModelList).mockImplementation(async ({ licenseKey }) => ({
    license:
      licenseKey === 'test-license'
        ? { plan: 'pro_plus' }
        : { plan: 'lite', proTrial: licenseKey === 'trial-license' ? activeTrial : expiredTrial },
    groups: [{ id: 'advanced', modelIds: ['advanced', 'blocked'] }],
    models: {
      advanced: { modelId: 'advanced', modelName: 'Advanced model', access: { available: true } },
      blocked: { modelId: 'blocked', modelName: 'Unavailable model', access: { available: false } },
    },
    imageModels: [{ modelId: 'image', modelName: 'Image model' }],
  }))

  const { result, rerender } = renderCatalog()
  await waitFor(() =>
    expect(result.current.chatboxAIModelAccess?.get('advanced')).toEqual({ selectable: true, label: 'Pro' })
  )
  expect(result.current.chatboxAIModelAccess?.get('blocked')).toEqual({ selectable: false, label: 'Unavailable' })

  settings.licenseKey = 'trial-license'
  rerender()
  await waitFor(() =>
    expect(result.current.chatboxAIModelAccess?.get('advanced')).toEqual({ selectable: true, label: 'Pro Trial' })
  )
  expect(result.current.selectableChatboxAIModels).toMatchObject([{ modelId: 'advanced' }])

  settings.licenseKey = 'expired-license'
  rerender()
  await waitFor(() =>
    expect(result.current.chatboxAIModelAccess?.get('advanced')).toEqual({ selectable: false, label: 'Requires Pro' })
  )
  expect(result.current.selectableChatboxAIModels).toEqual([])
})

it('uses the manifest when the catalog request fails', async () => {
  vi.mocked(getChatboxAIModelList).mockRejectedValue(new Error('Unavailable'))
  vi.mocked(getModelManifest).mockResolvedValue({
    groupName: 'Chatbox AI',
    models: [{ modelId: 'legacy', modelName: 'Legacy model' }],
    imageModels: [],
  })

  const { result } = renderCatalog()
  await waitFor(() => expect(result.current.isSuccess).toBe(true))

  expect(result.current.selectableChatboxAIModels).toMatchObject([{ modelId: 'legacy' }])
  expect(result.current.chatboxAIModelAccess).toBeUndefined()
  expect(getModelManifest).toHaveBeenCalledWith(
    { aiProvider: 'chatbox-ai', language: 'en', licenseKey: 'test-license' },
    expect.anything()
  )
})
