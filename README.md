# Isomite: encrypted Obsidian sync with Cloudflare R2

Isomite syncs an Obsidian vault between desktop and mobile devices through a private [Cloudflare R2](https://developers.cloudflare.com/r2/) bucket you control. Obsidian connects directly to R2. You don't need a server, a Worker or an Isomite account. This is an independent community plugin, not the official Obsidian Sync service.

**Keep an independent backup.** Use one dedicated bucket per vault. Don't run a second sync service on the same vault. Your Cloudflare account pays for R2 storage and requests.

## Install or upgrade

Isomite requires Obsidian 1.13.0 or later. In **Settings → Community plugins → Browse**, search for **Isomite**, install it and enable it.

For a manual installation, download `main.js`, `manifest.json` and `styles.css` from the same [GitHub release](https://github.com/ratatulieoi/obsidian-isomite/releases). Put them in `<vault>/.obsidian/plugins/isomite/`. If you use a custom configuration folder, substitute it for `.obsidian`. Reload Obsidian and enable the plugin.

### Upgrading from 0.6.2

1. Back up the vault. Save your R2 credentials and recovery key outside it.
2. **Update every device before changing sync scope.** Older clients can mistake exclusions for deletions or upload private settings. Don't downgrade a device after it has migrated its local state.
3. Restart Obsidian on each device. Open **Settings → Isomite → Connection and security**. If a saved key is missing, re-enter it and select **Save**. Select **Verify encryption**.
4. Check that you can unlock the bucket and that you have a separate copy of your credentials. Under **Confirm your credential backup**, select **I have a backup**. Until you confirm, old plaintext credentials can remain in the plugin folder.
5. Select **Sync**. If Isomite asks you to review an interrupted sync again, compare both versions before confirming. Otherwise let recovery finish and select **Sync** again.

The encrypted R2 format and vault keys stay the same. Isomite reads old checkpoints and recovery plans from plugin settings. It moves them to separate encrypted files as it saves progress. It also migrates local credentials to Obsidian secret storage. Old backups may still contain plaintext credentials.

Existing vaults keep their published rules. Unpublished 0.6.2 setup drafts keep your exclusions and start with private files excluded. If you cancelled setup before the first upload, Isomite checks for an empty bucket with encryption metadata. If you interrupted an approved upload, it can recognize encrypted files staged by that plan. Cancel if you expected to find an existing history.

## Set up the first device

Start with at least one file in scope. Use a private, empty R2 bucket. Create an R2 API token with **Object Read & Write** permission for that bucket only. If the bucket already holds an Isomite vault, [pair](#pair-another-device) or [recover](#recover-an-existing-vault) instead.

1. Open **Settings → Isomite**. Choose **New vault**.
2. Enter the S3 API endpoint, bucket, access key ID and secret access key from Cloudflare. The standard endpoint is `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`. Use the endpoint Cloudflare shows for an EU or FedRAMP bucket. If you paste the URL with `/<bucket>` at the end, Isomite fills in the bucket name.
3. Enter a long, unique vault passphrase. Select **Save**. **Discard** restores the previous setup values.
4. Select **Test connection**. This checks access and reports whether the bucket is empty. It does not test write permission.
5. Select **Verify encryption**. For a new vault, this creates the encryption metadata in R2. For an initialized bucket, it checks the saved key or passphrase.
6. Open **Connection and security**. Select **Copy recovery key**. Save it in a password manager outside the vault. Give the device a recognizable name, such as `Work laptop`.
7. Restart Obsidian. Verify encryption again. If you have saved the credentials and recovery key outside the vault, select **I have a backup**.
8. Check [sync scope](#choose-what-syncs). Select **Sync**, review the changes and select **Confirm and sync**.

**The first upload creates an unencrypted ZIP** of the files in scope under `.isomite-backups/` in this vault. Protect that folder. Leave enough free space for roughly the size of those files plus ZIP metadata. Obsidian's public adapter does not report available space. Isomite streams the archive to a temporary file and checks its size before renaming it. It still reads one complete source file at a time. Large attachments can strain mobile memory. Standard ZIP limits apply: fewer than 65,535 entries and less than 4 GiB including headers. If the backup fails, the upload stops.

## Pair another device

Start with an empty local vault when possible. If it already contains files, back it up first. Pairing does not create the first-upload ZIP.

1. On a device that has completed a sync, select **Settings → Isomite → Copy pairing code**.
2. On the new device, open **Settings → Isomite** and select **Pair device**.
3. Paste the entire code. Select **Import and connect**. Isomite verifies the bucket, key and vault identity before saving the connection.
4. Name the device. Select **Sync**. Check downloads, local uploads and conflict copies before you confirm.

**Anyone with the pairing code can read and change the synced vault.** The code contains R2 credentials and the passphrase or recovery key. Keep it out of notes, screenshots, messages and clipboard history. [If a code leaks, revoke its token](#protect-your-credentials).

## Recover an existing vault

If you lost every paired device, you need access to the original bucket and either the original passphrase or the recovery key. A recovery key does not include R2 credentials. Isomite cannot recover your files if you lose both ways to unlock them.

1. In a fresh local vault, open **Settings → Isomite → Recover vault**. Enter the original endpoint and bucket with a valid bucket-scoped token.
2. Enter your original passphrase and select **Save**. If you have a recovery key instead, leave the passphrase blank, select **Save**, then paste the key under **Unlock with recovery key** and select **Import**.
3. Select **Recover vault**. This reads the encrypted history without writing to R2. Check the bucket, vault ID, device, date, revision number and file count. If you recognize the vault, select **Connect this vault**.
4. Select **Sync** and review the plan. Connecting alone does not download files.

An imported recovery key takes priority over a saved passphrase. To switch back, first save a copy of the key outside the vault. Select **Clear recovery key**, save your original passphrase and select **Verify encryption**.

## Choose what syncs

In **Settings → Isomite → What to sync**, choose whether to include Obsidian settings, plugin data, plugin code or hidden files. New vaults leave these off. Plugin data and hidden files can contain credentials. Only sync plugin code between trusted devices.

### Advanced exclusions

**Existing vaults keep their rules.** To add the new presets, open **Advanced exclusions** and select **Use recommended**. This keeps your custom rules. New vaults start with all five presets on:

- **Obsidian appearance** keeps `appearance.json` in the device's configuration folder local, even when you sync other settings.
- **System files** skips Finder and Windows metadata such as `.DS_Store` and `Thumbs.db`.
- **Temporary files** skips editor swap files, temporary copies and partial downloads.
- **Local credentials** skips common environment, registry and private key files. Check your vault for other secrets.
- **Caches and dependencies** skips `node_modules`, `__pycache__` and `.cache` folders.

Git metadata (`.git`), local trash, workspace files, known Obsidian secrets, Isomite's plugin folder and its backups always stay local.

To exclude a folder or file, pick it under **Add a rule**. Choose **File type** for an extension such as `zip`, or **Pattern** for a wildcard such as `Archive/**/*.pdf`. Custom rules are case-sensitive. Use **Edit patterns as text** for multiple rules, one per line. Enter a file path in **Check a path** to see the result without opening or uploading the file.

Exclusions override **What to sync**. Select **Sync** to review changes before they apply to **all paired devices**. Automatic checks leave changes pending. If another device changed the rules, review the combined list. Excluding a file leaves existing copies and history intact. If you include it again, compare any differing versions before syncing.

## Review and sync

Use the ribbon button or the **Sync vault** command. Isomite compares this device with the latest encrypted revision and their last common checkpoint. The review lists required choices first, then deletions, replacements, scope changes and routine transfers. Search by path or move between pages. Expand a row to see sizes, conflict destinations and text previews. **Confirm and sync applies to every page**, including filtered-out paths. Totals count file contents before reuse of duplicate data.

- If only one side changed, its version replaces the other after confirmation. Local deletions go to the vault's trash.
- If one side deleted a file and the other edited it, choose whether to keep the edit or delete it.
- Isomite can merge non-overlapping text edits. If it cannot merge, or if the first comparison finds different files at the same path, it keeps both. The R2 version keeps the original path. The local version gets a separate conflict filename on both sides.
- If both copies match, Isomite records the common checkpoint even if no transfer is needed. A later edit then counts as a change on that side.
- If another device commits first, or files change during review, select **Sync** to review a fresh plan. For a case-only rename, use a distinct intermediate name and sync every device before renaming again. Resolve file/folder collisions before retrying.

Isomite reads every file in scope on the first check after loading the plugin or returning from the background. Later checks reuse saved hashes for unchanged files. If you restored files with another tool, or a change is missing, run **Verify all files and review sync**. This reads every file even if its size and timestamp look unchanged. It can take longer on large vaults.

If Isomite skips a nonportable path, it leaves both copies alone. Rename the local file or folder to sync it. To recover a remote version, restore a copy from history. For example, Isomite uses `_AUX.md` as the basis for a copy of `Project/AUX.md`.

**Check on startup** and **Check after saves** are optional. The latter waits for 30 seconds without edits. Checks can update a matching local checkpoint. They never initialize a bucket, write to R2, apply file changes or resume a previous sync. The desktop status bar shows the current state. Open Isomite settings for details and the last successful sync.

### Cancel or resume a sync

Before commit, select **Cancel** in the review or progress notice, or use the stop button on the ribbon. Isomite leaves your notes and the shared revision unchanged. An already completed backup or encrypted uploads not referenced by a revision may remain.

After confirmation, Isomite stages encrypted content and saves a recovery plan on this device. If R2 needs an update, Isomite publishes an immutable revision and conditionally updates the pointer to the latest revision. A download-only sync checks that the reviewed version is still current. Once commit starts, keep Obsidian open. Isomite applies local changes in order and saves progress after each file.

For regular text files, Isomite checks for editor saves while replacing the text. For binary replacements and deletions, it moves the original to a temporary folder under `.isomite-backups/`, checks the bytes it moved, then sends the original to local trash. These local files are not encrypted by Isomite. Keep both the plugin folder and `.isomite-backups/` intact until recovery finishes.

If a sync stops, don't keep editing the affected files. Reconnect and select **Sync** to check whether R2 accepted the change and finish the approved work. Isomite preserves unexpected local edits in recovery conflict copies. Check the path in the sync status before you sync again. If an earlier download is missing, Isomite downloads it again. It leaves notes you restored from trash for the next review. Select **Sync** again to check for newer changes. If Isomite cannot verify the history, stop and check the bucket and backups. Don't delete objects or reset the bucket to clear an error.

## Inspect history and restore a file

Open **Settings → Isomite → View history** or run **View sync history**. **Search index** filters revision numbers, dates and device names without downloading file lists. Older entries may lack summaries. **Search files and devices** reads up to five revisions per page and their retained parents as needed.

1. Select **View files and changes**. By default, Isomite compares the selected revision with its previous version if available. To compare two retained revisions, enter a different number and select **Compare**.
2. Search for a path. Turn off **Changes only** to include unchanged files. For consecutive revisions, the device shown is the one that saved the change. Longer comparisons show net changes, not authorship.
3. Expand the file. **Preview text** and **Compare text** support UTF-8 versions up to 1 MiB each. Long previews are truncated.
4. On the version you want, select **Restore as a copy**, then **Confirm restore**. Isomite verifies the file and creates a unique name under `Restored/`. It does not overwrite the original or rewind R2. The copy may upload at the next sync.

### Retention and storage

The history index keeps at least the latest 20 revisions and every revision from the last 30 days. **That does not cap storage.** Older versions and unreferenced uploads can remain in R2. Other devices or interrupted syncs may still need them. Isomite does not automatically delete them.

In history, open **Retention and storage** and select **Estimate bucket storage**. This lists objects and totals bytes for revisions, file contents and other objects, including those outside the index. It does not download file bodies or change the bucket. The estimate is not a bill. Avoid lifecycle rules that delete Isomite objects by age.

## Protect your credentials

Isomite uses Obsidian secret storage for the access key ID, secret access key, passphrase and imported recovery key. Other plugins can access those secrets. Protect the device and install only trusted plugins. Obsidian's public API does not let Isomite delete superseded secrets, so old or failed saves may leave unused entries.

Obsidian can return a new secret from memory before it saves the secret to disk. After setup, pairing or credential changes, keep a separate copy outside the vault. Restart Obsidian and verify encryption. Select **I have a backup** only after checking your independent copy. This removes previous credentials and old references from the active settings. It does not erase old backups or unused entries in Obsidian secret storage. If Isomite warns that a settings recovery file may still contain plaintext credentials, check write access and restart Obsidian. Keep the plugin folder private.

Isomite does not write newly entered credentials to plugin JSON. Until you confirm your backup, settings and temporary recovery files can still contain plaintext credentials from older versions. The plugin's `data.json` also contains your endpoint, bucket name, device identity, preferences, exclusions and references to secrets and encrypted local state. Never share the plugin folder or copy it between devices. If secret storage fails, re-enter the missing credentials and verify encryption. Isomite does not silently switch back to a superseded key.

If a pairing code leaks, revoke the exposed token in Cloudflare. Issue a replacement token for that bucket, update trusted devices, then verify encryption. **Replacing the token does not change the vault key.** To replace exposed encryption material, use a trusted local copy to set up a new empty bucket with a new passphrase and new credentials. Pair trusted devices again. Changing the passphrase field alone does not re-encrypt existing data or revoke access to copies already downloaded.

Isomite uses AES-256-GCM and separate keys for file contents, hidden object names and keyed content hashes. Cloudflare sees object sizes, request timing and the object-key structure. It cannot read encrypted notes, filenames, paths or revision details without the vault key. Isomite sends requests only to the configured Cloudflare R2 S3 endpoint. It has no analytics, advertising or developer-operated backend.

## Development

```bash
npm ci
npm run lint
npm test
npm run build
```

The build writes `main.js`. Install it with `manifest.json` and `styles.css`. See [CONTRIBUTING.md](CONTRIBUTING.md) for issue, pull-request, security, and release guidance.

Release assets include GitHub build-provenance attestations. Verify a downloaded release asset with:

```bash
gh attestation verify main.js --repo ratatulieoi/obsidian-isomite
```

## License

[MIT](LICENSE)
