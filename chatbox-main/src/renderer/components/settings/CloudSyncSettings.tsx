import { Alert, Button, Group, PasswordInput, Stack, Text, TextInput, Title } from '@mantine/core'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  cloudErrorText,
  connectCloud,
  DEFAULT_SYNC_URL,
  disconnectCloud,
  syncNow,
  useCloudSync,
} from '@/packages/cloud-sync'

export default function CloudSyncSettings() {
  const { t } = useTranslation()
  const { connection, status, lastSync, error } = useCloudSync()
  const [url, setUrl] = useState(DEFAULT_SYNC_URL)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const statusLabels = {
    disabled: 'Cloud sync is off',
    idle: 'Chats are synced',
    syncing: 'Syncing chats...',
    offline: 'Offline. Changes are saved on this device.',
    waiting: 'Waiting for local changes to finish...',
    error: 'Cloud sync will retry automatically',
  }

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setFormError(null)
    try {
      await action()
    } catch (error) {
      setFormError(cloudErrorText(error instanceof Error ? error.message : 'connection_failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Stack gap="sm">
      <Title order={5}>{t('Cloud sync')}</Title>
      <Text size="sm" c="dimmed">
        {t(
          'Automatically save chats and attachments to your server and update linked devices. Chats are encrypted on your device before upload.'
        )}
      </Text>
      {connection ? (
        <>
          <Text size="sm">{connection.url}</Text>
          <Text size="sm" role="status">
            {t(statusLabels[status])}
          </Text>
          {lastSync && (
            <Text size="xs" c="dimmed">
              {t('Last sync')}: {new Date(lastSync).toLocaleString()}
            </Text>
          )}
          <PasswordInput label={t('Device linking key')} value={connection.key} readOnly maw={560} autoComplete="off" />
          <Text size="sm" c="dimmed">
            {t(
              'Save this key and enter it on your other devices. Anyone with this key can read your cloud chats. A lost key cannot be recovered.'
            )}
          </Text>
          <Group>
            <Button variant="light" loading={status === 'syncing'} disabled={busy} onClick={() => void syncNow()}>
              {t('Sync now')}
            </Button>
            <Button variant="subtle" loading={busy} onClick={() => void run(disconnectCloud)}>
              {t('Disconnect this device')}
            </Button>
          </Group>
        </>
      ) : (
        <>
          <TextInput
            label={t('Cloud server')}
            value={url}
            onChange={(event) => setUrl(event.currentTarget.value)}
            maw={560}
            disabled={busy}
          />
          <PasswordInput
            label={t('Device linking key')}
            description={t('To link a device, paste the key from a device already connected to your cloud.')}
            value={key}
            onChange={(event) => setKey(event.currentTarget.value)}
            autoComplete="off"
            maw={560}
            disabled={busy}
          />
          <Group>
            <Button loading={busy} disabled={!key.trim()} onClick={() => void run(() => connectCloud(url, key))}>
              {t('Link this device')}
            </Button>
            <Button
              variant="light"
              loading={busy}
              disabled={!!key.trim()}
              onClick={() => void run(() => connectCloud(url))}
            >
              {t('Create cloud space')}
            </Button>
          </Group>
          <Text size="xs" c="dimmed">
            {t('Existing local chats will be added to the cloud. Provider settings and API keys stay on this device.')}
          </Text>
        </>
      )}
      {(formError || error) && (
        <Alert color="red" role="alert">
          {formError || cloudErrorText(error ?? 'connection_failed')}
        </Alert>
      )}
    </Stack>
  )
}
