import { Badge } from '@mantine/core'
import { useTranslation } from 'react-i18next'
import type { ChatboxAIModelAccess } from '@/hooks/useChatboxAIModels'

export function ChatboxAIModelBadge({
  access,
  legacyPro,
  ml,
}: {
  access?: ChatboxAIModelAccess
  legacyPro?: boolean
  ml?: 'xxs'
}) {
  const { t } = useTranslation()
  const label = access ? access.label : legacyPro ? 'Pro' : undefined
  if (!label) return null

  const color = access?.selectable === false ? 'gray' : label === 'Free' ? 'green' : 'chatbox-brand'
  return (
    <Badge color={color} size="xs" variant="light" ml={ml} className="shrink-0">
      {label === 'Pro' ? 'Pro' : t(label)}
    </Badge>
  )
}
