# Personal cloud chat synchronization

In **Settings → General Settings → Cloud sync**, choose **Create cloud space**
on the first device. Keep its 43-character linking key. On other devices running
this version, enter the same server URL and key and choose **Link this device**.
Existing local chats are added; an empty device downloads the existing cloud.
Disconnecting a device keeps both its local chats and the cloud copy.

The current personal deployment is:

- HTTPS: `https://chatbox.5-255-122-39.sslip.io:10443`
- Service: `chatbox-sync.service`, starts on boot, separate from FractalCloud.
- Source: `/opt/chatbox-sync/server.py`
- SQLite: `/var/lib/chatbox-sync/sync.sqlite3` (systemd StateDirectory).
- Internal listener: `127.0.0.1:5210`; public access goes through Caddy.
- Caddy configuration backup: `/etc/caddy/Caddyfile.before-chatbox-sync-20261107`.
- Amnezia still owns 443 and 8443. Existing services are not restarted.

The technical hostname resolves to the VPS through sslip.io. Caddy obtained a
public Let's Encrypt certificate through HTTP-01 on port 80 and renews it
automatically. Keep port 80 reachable for renewal. No custom domain or private
certificate installation is needed. A future domain can replace the hostname;
set the new server URL on each device and retain the same linking key.

## Behavior

The app checks for changes every five seconds while visible, when the network
returns, and when it resumes. Local persistence stays in place. An offline or
closed app sends pending edits when it opens again. A reply currently streaming
is synchronized after generation finishes. This does not run an always-on
Android background service.

Conversation names, ordering, stars, messages, threads/forks, per-chat appearance,
and referenced local attachment blobs are included. Provider credentials,
global app settings, knowledge-base databases, local file paths, and native
attachment indexing state stay on the device. Remote links to external files
still depend on the original external service; native RAG indexes are not copied.

Each conversation and its blobs form one encrypted record. Maximum request:
32 MiB including encryption/base64/JSON (roughly 24 MiB of source JSON). An
oversized chat reports an error while other uploads continue. The personal
server limits a cloud space to 512 MiB and 10,000 records including tombstones,
and all spaces together to 1 GiB. There are at most 32 cloud spaces.

Concurrent changes use revision compare-and-swap. If a downloaded version
collides with a local edit, the local version is kept as a separate chat marked
“Sync conflict copy”; the original follows the cloud version. An edit racing a
deletion is preserved as a copy. Deletion markers are retained permanently so
an offline device cannot silently restore a deleted chat. Deletions propagate
to linked devices; this synchronization is not a historical backup system.

AES-256-GCM encryption and a random 256-bit linking key protect content before
upload. Authentication is derived separately from that key. The server stores
opaque ciphertext, record identifiers, sizes and revisions; it never receives
the encryption key. The linking key is kept with local app data, so protect
device access and any exported app backups. Anyone with the key can read and
modify that cloud space; losing all copies of the key makes recovery impossible.

## Deploy and maintain

`server/chatbox-sync/` contains the dependency-free Python 3.12 server, systemd
unit, Caddy fragment and HTTP tests. Install files under the paths above; validate
Caddy before `systemctl reload caddy`. This reload preserves running services.
Do not replace the existing Caddyfile with the fragment. On a fresh installation:

```sh
python3 -m unittest discover -s server/chatbox-sync -p 'test_*.py' -v
caddy validate --config /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now chatbox-sync
systemctl reload caddy
curl --fail https://chatbox.5-255-122-39.sslip.io:10443/health
```

Back up the SQLite database with its online backup API, rather than copying a
live `.sqlite3` file alone. For example, as root on the VPS, create a destination
with restricted permissions and use:

```python
import os
import sqlite3
os.umask(0o077)
source = sqlite3.connect('file:/var/lib/chatbox-sync/sync.sqlite3?mode=ro', uri=True)
destination = sqlite3.connect('/your/private/backup/chatbox-sync.sqlite3')
with destination:
    source.backup(destination)
destination.close()
source.close()
```

The VPS backup taken before this feature was installed does not contain this
new service or its database. Include both in future VPS backups and retain a
linking key separately. A full client resync is required if restoring an older
server database: disconnect the app, remove its `cloud-sync-state-v1` local
sync journal, then link again; preserve local chat backups before doing this.

## Validation

```powershell
pnpm.cmd run check
pnpm.cmd exec vitest run src/renderer/packages/cloud-sync src/renderer/stores/sessionMutationLock.test.ts src/renderer/stores/sessionActions.test.ts src/renderer/stores/session/__tests__/streaming-message.test.ts
pnpm.cmd exec biome check src/renderer/packages/cloud-sync src/renderer/components/settings/CloudSyncSettings.tsx src/renderer/stores/sessionMutationLock.ts src/renderer/stores/sessionMutationLock.test.ts
pnpm.cmd run mobile:sync:android
pnpm.cmd run mobile:build:android
```

The live integration test is opt-in. It creates an isolated random cloud space,
exercises two independent clients and leaves only an encrypted deletion marker:

```powershell
$env:CHATBOX_SYNC_TEST_URL = 'https://chatbox.5-255-122-39.sslip.io:10443'
pnpm.cmd exec vitest run src/renderer/packages/cloud-sync/live.test.ts
```

## Verification on 2026-11-07

- `pnpm.cmd run check`: passed.
- Focused Vitest run including the live HTTPS test: 33 passed.
- Python HTTP/SQLite server tests: 4 passed locally and on the VPS.
- Targeted Biome check on the sync implementation and session integration:
  no errors. Existing warnings in `chatStore.ts` remain.
- `mobile:sync:android` and `mobile:build:android`: passed using the existing
  toolchain. Renderer output and `android/app/src/main/assets/public/` were
  regenerated by the scripts; no generated web assets were hand-edited and
  no tracked native/Capacitor files changed.
- Pixel 9 Pro emulator, Android 15: created a cloud through the app UI; verified
  encrypted upload; a linked client's reply and attachment automatically
  reached native SQLite/blob storage and appeared in the chat UI. Edited the
  synthetic message through the UI with networking disabled, confirmed local
  persistence and an unchanged cloud revision, then verified automatic upload
  on reconnect. A linked client's deletion automatically removed the native row.
  These tests passed again on the final build, using an isolated test package.
- The emulator's installed WebView 156 intermittently crashed in its native
  `MemoryInfra` thread, including before cloud sync was enabled. The successful
  feature checks above do not establish long-running stability on a physical
  phone; that remains untested. No native layout/inset changes were made.
- A broader test run found 119 passing files, with unrelated environment/baseline
  failures: missing Electron installation, a test without `localStorage`, and a
  Unix-path expectation on Windows. The Russian translation file also contains
  three pre-existing duplicate keys (`Expired`, `Failed`, `Queued`); they were
  preserved instead of changing unrelated translations.
- Caddy kept PID 808 and FractalCloud PID 813; both Amnezia containers retained
  their uptime. Grafana, InfluxDB, Node-RED, Mosquitto, Telegraf and Docker were
  confirmed active after deployment. Temporary deployment files were removed.

User APK: `release/build/Chatbox-cloud-sync-debug.apk`, package
`xyz.chatboxapp.ce`, min SDK 24, target SDK 36. SHA-256:

```text
111569EFA318886C8A1697EBBFA23E5F875F64880575B0831B062A474D389D74
```
