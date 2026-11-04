import type { Session } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { withBackgroundGeneration } from '@/native/generation-background'
import { runManualCompactionWithUIState } from './compaction'

const mocks = vi.hoisted(() => ({
  begin: vi.fn(),
  end: vi.fn(),
  getSession: vi.fn(),
  getSessionSettings: vi.fn(),
  updateSessionWithMessages: vi.fn(),
  setCompactionUIState: vi.fn(),
  createModel: vi.fn(),
  chat: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'android' },
  registerPlugin: () => ({ begin: mocks.begin, end: mocks.end }),
}))
vi.mock('@/stores/chatStore', () => ({
  getSession: mocks.getSession,
  getSessionSettings: mocks.getSessionSettings,
  updateSessionWithMessages: mocks.updateSessionWithMessages,
}))
vi.mock('@/stores/atoms/compactionAtoms', () => ({ setCompactionUIState: mocks.setCompactionUIState }))
vi.mock('@/stores/settingsStore', () => ({
  settingsStore: {
    getState: () => ({
      getSettings: () => ({ language: 'en', defaultChatModel: { provider: 'xAI', model: 'grok-4' } }),
    }),
  },
}))
vi.mock('@/stores/settingActions', () => ({ getRemoteConfig: () => ({}) }))
vi.mock('@/adapters', () => ({ createModel: mocks.createModel }))
vi.mock('@/i18n/locales', () => ({ languageNameMap: { en: 'English' } }))
vi.mock('@/packages/model-calls', () => ({ generateText: vi.fn() }))
vi.mock('@/packages/model-calls/message-utils', () => ({ convertToModelMessages: () => Promise.resolve([]) }))
vi.mock('@/packages/prompts', () => ({
  resolveCompactionPrompt: () => 'Summarize the conversation',
  summarizeConversation: (messages: unknown) => messages,
}))
vi.mock('./context-tokens', () => ({ getContextMessagesForTokenEstimation: (session: Session) => session.messages }))
vi.mock('@sentry/react', () => ({ captureException: vi.fn() }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

const summaryResponse = { contentParts: [{ type: 'text', text: 'Conversation summary' }] }

describe('Android compaction background protection', () => {
  const activeRequests = new Set<string>()
  let session: Session

  beforeEach(() => {
    vi.resetAllMocks()
    activeRequests.clear()
    let requestNumber = 0
    mocks.begin.mockImplementation(() => {
      const id = `request-${++requestNumber}`
      activeRequests.add(id)
      return Promise.resolve({ id })
    })
    mocks.end.mockImplementation(({ id }: { id: string }) => {
      activeRequests.delete(id)
      return Promise.resolve()
    })
    session = {
      id: 'grok-session',
      name: 'Grok conversation',
      settings: { provider: 'xAI', modelId: 'grok-4' },
      messages: [{ id: 'user-1', role: 'user', contentParts: [{ type: 'text', text: 'Conversation to summarize' }] }],
    } as Session
    mocks.getSession.mockImplementation(() => {
      expect(activeRequests.size).toBeGreaterThan(0)
      return Promise.resolve(session)
    })
    mocks.getSessionSettings.mockResolvedValue(session.settings)
    mocks.createModel.mockResolvedValue({ isSupportVision: () => false, chat: mocks.chat })
    mocks.chat.mockResolvedValue(summaryResponse)
    mocks.updateSessionWithMessages.mockImplementation((_id: string, update: (current: Session) => Session) => {
      session = update(session)
      return Promise.resolve()
    })
  })

  it('protects model initialization, streamed Grok summary and final persistence', async () => {
    const modelReady = deferred<{ isSupportVision: () => boolean; chat: typeof mocks.chat }>()
    const response = deferred<typeof summaryResponse>()
    const saved = deferred<void>()
    mocks.createModel.mockReturnValue(modelReady.promise)
    mocks.chat.mockReturnValue(response.promise)
    mocks.updateSessionWithMessages.mockImplementation((_id: string, update: (current: Session) => Session) => {
      session = update(session)
      return saved.promise
    })

    const result = runManualCompactionWithUIState(session.id)
    await vi.waitFor(() => expect(mocks.createModel).toHaveBeenCalledOnce())
    expect(mocks.createModel).toHaveBeenCalledWith(expect.objectContaining({ provider: 'xAI', modelId: 'grok-4' }))
    expect(activeRequests.size).toBe(1)
    modelReady.resolve({ isSupportVision: () => false, chat: mocks.chat })
    await vi.waitFor(() => expect(mocks.chat).toHaveBeenCalledOnce())
    const options = mocks.chat.mock.calls[0][1]
    options.onResultChange({ contentParts: [{ type: 'text', text: 'Partial summary' }] })
    expect(mocks.setCompactionUIState).toHaveBeenCalledWith(session.id, { streamingText: 'Partial summary' })
    expect(mocks.end).not.toHaveBeenCalled()

    response.resolve(summaryResponse)
    await vi.waitFor(() => expect(mocks.updateSessionWithMessages).toHaveBeenCalledOnce())
    expect(mocks.end).not.toHaveBeenCalled()
    saved.resolve()
    await expect(result).resolves.toMatchObject({ success: true, compacted: true })
    expect(session.messages.at(-1)).toMatchObject({ isSummary: true, contentParts: summaryResponse.contentParts })
    expect(mocks.setCompactionUIState).toHaveBeenLastCalledWith(session.id, {
      status: 'idle',
      error: null,
      streamingText: '',
    })
    expect(activeRequests.size).toBe(0)
  })

  it.each(['initialization', 'stream', 'persistence'] as const)(
    'releases protection after %s failure',
    async (stage) => {
      const error = new Error(`${stage} failed`)
      const failingOperation = {
        initialization: mocks.createModel,
        stream: mocks.chat,
        persistence: mocks.updateSessionWithMessages,
      }[stage]
      failingOperation.mockRejectedValueOnce(error)
      await expect(runManualCompactionWithUIState(session.id)).resolves.toMatchObject({ success: false, error })
      expect(activeRequests.size).toBe(0)
      expect(mocks.setCompactionUIState).toHaveBeenLastCalledWith(session.id, {
        status: 'failed',
        error: error.message,
        streamingText: '',
      })
      // A failed compaction must also release the per-session deduplication guard.
      await expect(runManualCompactionWithUIState(session.id)).resolves.toMatchObject({
        success: true,
        compacted: true,
      })
      expect(activeRequests.size).toBe(0)
    }
  )

  it('releases protection when the session no longer exists', async () => {
    mocks.getSession.mockResolvedValue(undefined)
    await expect(runManualCompactionWithUIState(session.id)).resolves.toMatchObject({
      success: false,
      compacted: false,
    })
    expect(mocks.chat).not.toHaveBeenCalled()
    expect(activeRequests.size).toBe(0)
    expect(mocks.end).toHaveBeenCalledOnce()
  })

  it.each(['chat', 'summary'])('keeps the other operation protected when %s finishes first', async (first) => {
    const chatDone = deferred<void>()
    const summaryDone = deferred<typeof summaryResponse>()
    mocks.chat.mockReturnValue(summaryDone.promise)
    const chat = withBackgroundGeneration(() => chatDone.promise)
    const summary = runManualCompactionWithUIState(session.id)
    await vi.waitFor(() => expect(mocks.chat).toHaveBeenCalledOnce())
    expect(activeRequests.size).toBe(2)
    if (first === 'chat') {
      chatDone.resolve()
      await chat
      expect(activeRequests.size).toBe(1)
      summaryDone.resolve(summaryResponse)
      await summary
    } else {
      summaryDone.resolve(summaryResponse)
      await summary
      expect(activeRequests.size).toBe(1)
      chatDone.resolve()
      await chat
    }
    expect(activeRequests.size).toBe(0)
  })
})
