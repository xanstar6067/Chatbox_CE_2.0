import { createFileRoute } from '@tanstack/react-router'
import { CharacterLibrary } from '@/components/Characters'

export const Route = createFileRoute('/settings/characters')({ component: RouteComponent })

export function RouteComponent() {
  return <CharacterLibrary />
}
