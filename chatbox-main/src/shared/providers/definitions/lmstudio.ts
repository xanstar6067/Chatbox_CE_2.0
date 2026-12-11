import { ModelProviderEnum, ModelProviderType } from '../../types'
import { defineProvider } from '../registry'
import LMStudio from './models/lmstudio'

const DEFAULT_API_HOST = 'http://127.0.0.1:1234'

export const lmStudioProvider = defineProvider({
  id: ModelProviderEnum.LMStudio,
  name: 'LM Studio',
  type: ModelProviderType.OpenAI,
  defaultSettings: {
    apiHost: DEFAULT_API_HOST,
  },
  createModel: (config) => {
    return new LMStudio(
      {
        apiHost: config.formattedApiHost || DEFAULT_API_HOST,
        apiKey: config.effectiveApiKey.trim(),
        model: config.model,
        temperature: config.settings.temperature,
        topP: config.settings.topP,
        maxOutputTokens: config.settings.maxTokens,
        stream: config.settings.stream,
        useProxy: config.dependencies.platformType === 'mobile',
      },
      config.dependencies
    )
  },
  getDisplayName: (modelId, providerSettings) => {
    return `LM Studio API (${providerSettings?.models?.find((m) => m.modelId === modelId)?.nickname || modelId})`
  },
})
