import {
  ActionIcon,
  Avatar,
  Button,
  Checkbox,
  FileButton,
  Flex,
  Group,
  Stack,
  Text,
  Textarea,
  TextInput,
  Title,
  UnstyledButton,
} from '@mantine/core'
import type { Session } from '@shared/types'
import { IconChevronDown, IconChevronRight, IconPlus, IconSearch, IconX } from '@tabler/icons-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useCharacters } from '@/stores/characters'
import { createSession, deleteSession, getSession, listAllSessionsMeta, updateSession } from '@/stores/chatStore'
import { AdaptiveModal } from './common/AdaptiveModal'

type Draft = Pick<Session, 'id' | 'name' | 'characterDescription' | 'picUrl'>

function Portrait({ card }: { card: Draft }) {
  return (
    <Avatar radius="xl" size="md" src={card.picUrl}>
      {card.name.trim().slice(0, 1)}
    </Avatar>
  )
}

function CharacterEditor({ initial, close }: { initial: Draft; close: (id?: string) => void }) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState(initial)
  const [owners, setOwners] = useState<string[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(false)
    try {
      await action()
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  async function save() {
    const fields = {
      name: draft.name.trim(),
      characterDescription: draft.characterDescription?.trim() ?? '',
      picUrl: draft.picUrl,
    }
    if (initial.id) {
      await updateSession(initial.id, fields)
      close(initial.id)
    } else {
      const card = await createSession({ ...fields, hidden: true, type: 'chat', messages: [] })
      close(card.id)
    }
  }

  async function remove() {
    if (!owners) {
      const ids: string[] = []
      for (const meta of await listAllSessionsMeta()) {
        if ((await getSession(meta.id))?.characterIds?.includes(initial.id)) ids.push(meta.id)
      }
      setOwners(ids)
      return
    }
    for (const id of owners) {
      await updateSession(id, (old) => {
        if (!old) throw new Error('Missing conversation')
        return { ...old, characterIds: old.characterIds?.filter((key) => key !== initial.id) }
      })
    }
    await deleteSession(initial.id)
    close()
  }

  async function upload(file: File) {
    const bitmap = await createImageBitmap(file)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 192
    const size = Math.min(bitmap.width, bitmap.height)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas unavailable')
    ctx.drawImage(bitmap, (bitmap.width - size) / 2, (bitmap.height - size) / 2, size, size, 0, 0, 192, 192)
    bitmap.close()
    const picUrl = canvas.toDataURL('image/jpeg', 0.85)
    setDraft((old) => ({ ...old, picUrl }))
  }

  return (
    <AdaptiveModal
      opened
      onClose={() => {
        if (!busy) close()
      }}
      title={initial.id ? t('Edit character') : t('New character')}
    >
      <Stack gap="sm">
        {owners ? (
          <Text>{t('Delete this character and detach from {{count}} conversations?', { count: owners.length })}</Text>
        ) : (
          <>
            <Group>
              <Portrait card={draft} />
              <FileButton
                accept="image/png,image/jpeg,image/webp"
                onChange={(file) => {
                  if (file) void run(() => upload(file))
                }}
              >
                {(props) => (
                  <Button {...props} variant="light" disabled={busy}>
                    {t('Choose avatar')}
                  </Button>
                )}
              </FileButton>
              {draft.picUrl && (
                <Button variant="subtle" onClick={() => setDraft({ ...draft, picUrl: undefined })}>
                  {t('Remove')}
                </Button>
              )}
            </Group>
            <TextInput
              required
              label={t('Name')}
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.currentTarget.value })}
            />
            <Textarea
              label={t('Description')}
              autosize
              minRows={5}
              maxRows={12}
              value={draft.characterDescription ?? ''}
              onChange={(e) => setDraft({ ...draft, characterDescription: e.currentTarget.value })}
            />
            {initial.id && (
              <Text size="xs" c="dimmed">
                {t('Edits apply to all linked conversations.')}
              </Text>
            )}
          </>
        )}
        {error && <Text c="red">{t('Could not update character. Please try again.')}</Text>}
        <Group justify="space-between">
          {initial.id && (
            <Button color="red" variant={owners ? 'filled' : 'subtle'} disabled={busy} onClick={() => run(remove)}>
              {t('Delete')}
            </Button>
          )}
          <Button variant="default" disabled={busy} onClick={() => (owners ? setOwners(undefined) : close())}>
            {t('Cancel')}
          </Button>
          {!owners && (
            <Button disabled={!draft.name.trim() || busy} onClick={() => run(save)}>
              {t('Save')}
            </Button>
          )}
        </Group>
      </Stack>
    </AdaptiveModal>
  )
}

type Selection = { ids: string[]; onChange: (ids: string[]) => void }

export function CharacterLibrary({ selection }: { selection?: Selection }) {
  const { t } = useTranslation()
  const { data: cards = [], isLoading, isError } = useCharacters()
  const [search, setSearch] = useState('')
  const [draft, setDraft] = useState<Draft>()
  const results = cards
    .filter((card) => card.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name))
  return (
    <Stack gap="sm" p={selection ? 0 : 'md'}>
      {!selection && <Title order={5}>{t('Characters')}</Title>}
      <Button variant="light" leftSection={<IconPlus size={16} />} onClick={() => setDraft({ id: '', name: '' })}>
        {t('New character')}
      </Button>
      <TextInput
        leftSection={<IconSearch size={16} />}
        placeholder={t('Search characters') ?? ''}
        value={search}
        onChange={(e) => setSearch(e.currentTarget.value)}
      />
      <Stack gap="xs" style={selection ? { maxHeight: '32vh', overflowY: 'auto' } : undefined}>
        {results.map((card) => {
          const checked = selection?.ids.includes(card.id)
          return (
            <UnstyledButton
              key={card.id}
              py="xs"
              onClick={() => {
                if (!selection) setDraft(card)
                else
                  selection.onChange(
                    checked ? selection.ids.filter((id) => id !== card.id) : [...selection.ids, card.id]
                  )
              }}
            >
              <Group wrap="nowrap" gap="sm">
                <Portrait card={card} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Text truncate fw={500}>
                    {card.name}
                  </Text>
                  <Text truncate size="xs" c="dimmed">
                    {card.characterDescription}
                  </Text>
                </div>
                {selection ? <Checkbox.Indicator checked={checked} /> : <IconChevronRight size={16} />}
              </Group>
            </UnstyledButton>
          )
        })}
        {!results.length && (
          <Text size="sm" c="dimmed">
            {isLoading ? t('Loading...') : isError ? t('Could not load characters') : t('No characters found')}
          </Text>
        )}
      </Stack>
      {draft && (
        <CharacterEditor
          initial={draft}
          close={(id) => {
            setDraft(undefined)
            if (id && selection) selection.onChange([...selection.ids, id])
          }}
        />
      )}
    </Stack>
  )
}

export function CharacterPicker({ ids = [], onChange }: { ids?: string[]; onChange: Selection['onChange'] }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const { data } = useCharacters(ids)
  return (
    <Stack gap="xs">
      <Text fw={700}>{t('Characters')}</Text>
      <Button
        variant="default"
        fullWidth
        justify="space-between"
        rightSection={open ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
        onClick={() => setOpen(!open)}
      >
        {ids.length ? t('Selected: {{count}}', { count: ids.length }) : t('Add characters')}
      </Button>
      {data && data.length > 0 && (
        <Text size="sm" lineClamp={2}>
          {data.map((c) => c.name).join(', ')}
        </Text>
      )}
      {data && data.length < ids.length && (
        <Button variant="subtle" onClick={() => onChange(data.map((c) => c.id))}>
          {t('Detach missing characters')}
        </Button>
      )}
      {open && <CharacterLibrary selection={{ ids, onChange }} />}
    </Stack>
  )
}

export function CharacterChips({ ids = [], onChange }: { ids?: string[]; onChange: Selection['onChange'] }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const { data: cards = [] } = useCharacters(ids)
  return (
    <Stack gap="xs">
      <Text size="xxs" c="chatbox-tertiary">
        {t('Characters').toUpperCase()}
      </Text>
      <Flex gap="xs" wrap="wrap" align="center">
        {cards.map((card) => (
          <Flex
            key={card.id}
            align="center"
            gap="xxs"
            py={4}
            pl="xs"
            pr={4}
            bg="var(--chatbox-background-brand-secondary)"
            className="rounded-full"
          >
            <Avatar radius="xl" size={20} src={card.picUrl}>
              {card.name.trim().slice(0, 1)}
            </Avatar>
            <Text size="sm" fw={600} lineClamp={1} className="max-w-[40vw]">
              {card.name}
            </Text>
            <ActionIcon
              variant="transparent"
              size={20}
              c="chatbox-tertiary"
              aria-label={t('Remove')}
              onClick={() => onChange(ids.filter((id) => id !== card.id))}
            >
              <IconX size={14} />
            </ActionIcon>
          </Flex>
        ))}
        <Button
          variant="default"
          size="compact-sm"
          radius="xl"
          leftSection={<IconPlus size={14} />}
          onClick={() => setOpen(true)}
        >
          {t('Add characters')}
        </Button>
      </Flex>
      <AdaptiveModal opened={open} onClose={() => setOpen(false)} title={t('Characters')} centered size="lg">
        <CharacterLibrary selection={{ ids, onChange }} />
      </AdaptiveModal>
    </Stack>
  )
}
