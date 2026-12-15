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

export type ChatboxAIModelAccess = {
  selectable: boolean
  label?: 'Free' | 'Pro' | 'Pro Trial' | 'Requires Pro' | 'Unavailable'
}

function getModelAccess(
  groupId: string,
  available: boolean,
  hasAdvancedAccess: boolean,
  trialActive: boolean
): ChatboxAIModelAccess {
  if (groupId === 'advanced' && !hasAdvancedAccess) return { selectable: false, label: 'Requires Pro' }
  if (!available) return { selectable: false, label: 'Unavailable' }
  if (groupId === 'advanced') return { selectable: true, label: trialActive ? 'Pro Trial' : 'Pro' }
  if (groupId === 'basic') return { selectable: true, label: 'Free' }
  return { selectable: true }
}

function readCatalog(catalog: ChatboxAIModelList, now = Date.now()) {
  const { plan, proTrial } = catalog.license
  const trialStart = Date.parse(proTrial?.startsAt ?? '')
  const trialEnd = Date.parse(proTrial?.expiresAt ?? '')
  const trialActive = plan === 'lite' && now >= trialStart && now < trialEnd
  const hasAdvancedAccess = plan === 'pro' || plan === 'pro_plus' || trialActive
  const models = new Map<string, RemoteModelInfo>()
  const accessById = new Map<string, ChatboxAIModelAccess>()
  for (const group of catalog.groups) {
    for (const id of group.modelIds) {
      if (!Object.hasOwn(catalog.models, id)) continue
      const model = catalog.models[id]
      if (!models.has(model.modelId)) models.set(model.modelId, model)
      const access = getModelAccess(group.id, model.access.available, hasAdvancedAccess, trialActive)
      const previousAccess = accessById.get(model.modelId)
      if (!previousAccess || access.label === 'Free' || (access.selectable && !previousAccess.selectable)) {
        accessById.set(model.modelId, access)
      }
    }
  }

  return {
    models: [...models.values()],
    accessById,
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
        chatboxAIModelAccess: hasCatalogModels ? current?.accessById : undefined,
        trialChangesAt: current?.trialChangesAt,
      }
    },
    staleTime: (query) =>
      Math.min(3600 * 1000, (query.state.data?.trialChangesAt ?? Infinity) - query.state.dataUpdatedAt),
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

  const chatboxAIModelAccess = data?.chatboxAIModelAccess
  const selectableChatboxAIModels = useMemo(
    () => chatboxAIModels.filter((model) => chatboxAIModelAccess?.get(model.modelId)?.selectable !== false),
    [chatboxAIModelAccess, chatboxAIModels]
  )

  return {
    allChatboxAIModels,
    chatboxAIModels,
    selectableChatboxAIModels,
    chatboxAIModelAccess,
    chatboxAIImageModels,
    ...others,
  }
}

export default useChatboxAIModels
