import { useQuery } from '@tanstack/react-query'
import { characterQueryKey, isCharacter, isCharacterId } from '@/packages/characters'
import storage from '@/storage'
import { getSession } from './chatStore'

export async function resolveCharacters(ids: string[]) {
  const cards = await Promise.all([...new Set(ids)].filter(isCharacterId).map(getSession))
  return cards.filter(isCharacter)
}

export function useCharacters(ids?: string[]) {
  return useQuery({
    queryKey: [...characterQueryKey, ids ?? 'all'],
    enabled: !ids || ids.length > 0,
    queryFn: async () => {
      if (ids) return resolveCharacters(ids)
      const keys = await storage.getAllKeys()
      return resolveCharacters(keys.filter((key) => key.startsWith('session:')).map((key) => key.slice(8)))
    },
  })
}
