import { ModelProviderEnum, type ProviderModelInfo } from '@shared/types'
import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import {
  type ChatboxAIModelList,
  getChatboxAIModelList,
  getModelManifest,
  type RemoteModelInfo,
} from '@/packages/remote'
import { settingsStore, useLanguage, useProviderSettings, useSettingsStore } from '@/stores/settingsStore'
import { IS_ANDROID_FORK_BUILD } from '@/variables'

function toProviderModel(model: RemoteModelInfo): ProviderModelInfo {
  return {
    modelId: model.modelId,
    nickname: model.modelName,
    labels: model.labels,
    capabilities: model.capabilities,
    type: model.type,
    apiStyle: model.apiStyle,
    contextWindow: model.contextWindow || undefined,
  }
}

function readCatalog(catalog: ChatboxAIModelList, now = Date.now()) {
  const { plan, proTrial } = catalog.license
  const trialStart = Date.parse(proTrial?.startsAt ?? '')
  const trialEnd = Date.parse(proTrial?.expiresAt ?? '')
  const trialActive = plan === 'lite' && now >= trialStart && now < trialEnd
  const hasAdvancedAccess = plan === 'pro' || plan === 'pro_plus' || trialActive
  const models = new Map<string, RemoteModelInfo>()
  const selectableIds = new Set<string>()
  for (const group of catalog.groups) {
    for (const id of group.modelIds) {
      if (!Object.hasOwn(catalog.models, id)) continue
      const model = catalog.models[id]
      if (!models.has(model.modelId)) models.set(model.modelId, model)
      if (model.access.available && (group.id !== 'advanced' || hasAdvancedAccess)) {
        selectableIds.add(model.modelId)
      }
    }
  }

  return {
    models: [...models.values()],
    selectableIds: [...selectableIds],
    trialChangesAt: trialActive ? trialEnd : plan === 'lite' && trialStart > now ? trialStart : undefined,
  }
}

const useChatboxAIModels = () => {
  const language = useLanguage()
  const { providerSettings: chatboxAISettings, setProviderSettings } = useProviderSettings(ModelProviderEnum.ChatboxAI)
  const licenseKey = useSettingsStore((state) => state.licenseKey)

  const { data, ...others } = useQuery({
    queryKey: ['chatbox-ai-models', language, licenseKey],
    queryFn: async (context) => {
      const signal = IS_ANDROID_FORK_BUILD ? context.signal : undefined
      const catalog = signal
        ? await getChatboxAIModelList({ licenseKey, language }, signal).catch(() => {
            signal.throwIfAborted()
            return undefined
          })
        : undefined
      const current = catalog && readCatalog(catalog)
      const hasCatalogModels = !!current?.models.length
      const hasCatalogImages = !!catalog?.imageModels.length
      const manifest =
        hasCatalogModels && hasCatalogImages
          ? undefined
          : await getModelManifest({ aiProvider: ModelProviderEnum.ChatboxAI, licenseKey, language }, signal).catch(
              (error: unknown) => {
                if (!hasCatalogModels) throw error
                return undefined
              }
            )
      signal?.throwIfAborted()

      const models = (hasCatalogModels ? current?.models : manifest?.models)?.map(toProviderModel) ?? []
      const imageModels = hasCatalogImages ? catalog?.imageModels : manifest?.imageModels

      if (models.length > 0 && settingsStore.getState().licenseKey === licenseKey) {
        setProviderSettings({ models })
      }

      return {
        models,
        imageModels,
        selectableIds: hasCatalogModels ? current?.selectableIds : undefined,
        trialChangesAt: current?.trialChangesAt,
      }
    },
    staleTime: 3600 * 1000,
    refetchOnWindowFocus: IS_ANDROID_FORK_BUILD ? 'always' : true,
    refetchInterval: (query) => {
      const delay = (query.state.data?.trialChangesAt ?? 0) - Date.now()
      return delay > 0 ? Math.min(delay + 1000, 2_147_483_647) : false
    },
  })

  const allChatboxAIModels = useMemo(() => data?.models || [], [data])

  const chatboxAIImageModels = useMemo(
    () => data?.imageModels?.map((model) => ({ ...toProviderModel(model), type: model.type || 'image' })) || [],
    [data]
  )

  const chatboxAIModels = useMemo(
    () => allChatboxAIModels.filter((m) => !chatboxAISettings?.excludedModels?.includes(m.modelId)),
    [allChatboxAIModels, chatboxAISettings]
  )

  const selectableChatboxAIModels = useMemo(() => {
    if (!data?.selectableIds) return chatboxAIModels
    const selectableIds = new Set(data.selectableIds)
    return chatboxAIModels.filter((model) => selectableIds.has(model.modelId))
  }, [data?.selectableIds, chatboxAIModels])

  return { allChatboxAIModels, chatboxAIModels, selectableChatboxAIModels, chatboxAIImageModels, ...others }
}

export default useChatboxAIModels
