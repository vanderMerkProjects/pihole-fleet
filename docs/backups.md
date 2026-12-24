# Backups

Pi-hole Fleet keeps **Teleporter backups** of your Pi-holes in one or more destinations:

- **on demand** (Backups page → *Back up now*),
- **on a schedule** (`backups.schedule` / `BACKUP_SCHEDULE`),
- **before a sync job changes anything** (per job, *Back up the instances a run changes*).

Each backup is a Teleporter archive, the same file Pi-hole's own *Settings → Teleporter* produces: settings
(`pihole.toml`), the list tables of the gravity database (domains, adlists, groups, clients — not the
downloaded blocklist contents), local DNS records, DHCP leases and the network device list. Archives are small.
**It contains the Pi-hole password hash**, so keep backups private and consider encryption.

## Destinations

| Type | Use it for | Configure |
| --- | --- | --- |
| `local` | A folder — including an **SMB/NFS share or USB disk mounted into the container** | Backup settings page, `BACKUP_DIR=/backups`, or YAML `{type: local, path}` |
| `s3` | AWS S3 and S3-compatible stores: MinIO, Backblaze B2, Wasabi, Cloudflare R2, Garage, Ceph, rclone, … | Backup settings page, `BACKUP_S3_*`, or YAML `{type: s3, …}` |
| `webdav` | Nextcloud, ownCloud, Synology/QNAP WebDAV, rclone, … | Backup settings page, `BACKUP_WEBDAV_*`, or YAML `{type: webdav, …}` |

When the environment and config file name **no destination** and `DATA_DIR` is set, backups go to
`DATA_DIR/backups`. That built-in destination stays when you add destinations on the Backup settings page, so the
backups already in it stay listed and pruned; turn it off there (or with `BACKUP_DEFAULT_LOCAL=false`) to stop
using it. Every backup is written to **all** destinations unless you pick some.

### Backup settings page

With `DATA_DIR` set, **Admin → Backup settings** (also linked from the Backups page) adds, edits and removes
destinations and sets the schedule, the instances to back up and retention. A destination is saved only after a
test: the app writes, reads back, lists and deletes a small file (`.pihole-fleet-write-test-…`) there. A folder must
already exist in the container (mount your share or disk first), so a typo can't send backups into the
container's own file system, where the next image update would lose them. Credentials are stored
in `DATA_DIR/app-settings.json` (owner-only) and never shown again; leave a credential field empty to keep the
stored one. Stored S3 keys are kept only while the endpoint stays the same, and a stored WebDAV password only
while the server and username stay the same, so they are never sent to another server.

Settings from the environment or config file win: a destination with the same id, or a schedule, instance
selection or retention value set there, is shown as *environment* and can't be changed on the page. The
passphrase can only be set in the environment or config file. Removing a destination leaves its backups in
place (the app just stops listing and pruning them); a destination that a sync job backs up to can't be removed
until the job is changed.

### Environment variables

| Variable | Meaning |
| --- | --- |
| `BACKUP_DIR` | Local folder (destination id `local`). |
| `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_PREFIX` | S3 bucket; region (default `us-east-1`); endpoint for non-AWS stores; key prefix. |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` (or `…_FILE`) | S3 credentials. |
| `BACKUP_S3_FORCE_PATH_STYLE`, `BACKUP_S3_INSECURE_TLS` | Path-style URLs (default on with a custom endpoint); accept a self-signed certificate. |
| `BACKUP_WEBDAV_URL`, `BACKUP_WEBDAV_USERNAME`, `BACKUP_WEBDAV_PASSWORD` (or `…_FILE`), `BACKUP_WEBDAV_INSECURE_TLS` | WebDAV folder URL and login. |
| `BACKUP_SCHEDULE`, `BACKUP_TIMEZONE` | Cron schedule for automatic backups, e.g. `0 3 * * *`. |
| `BACKUP_KEEP_LAST`, `BACKUP_KEEP_DAYS`, `BACKUP_KEEP_PRE_SYNC` | Retention (defaults 30, unlimited, 10). |
| `BACKUP_PASSPHRASE` (or `…_FILE`) | Encrypt new backups (AES-256-GCM, key from the passphrase with scrypt). Keep the passphrase safe: encrypted backups can't be read without it, and changing it leaves older backups readable only with the old one. |

### YAML

```yaml
backups:
  destinations:
    - { id: nas, type: local, path: /backups }            # e.g. an SMB share mounted at /backups
    - id: offsite
      type: s3
      endpoint: https://s3.eu-central-003.backblazeb2.com
      region: eu-central-003
      bucket: my-pihole-backups
      prefix: home
      accessKeyId: 003abc…
      secretAccessKeyFile: /run/secrets/b2-key
    - id: cloud
      type: webdav
      url: https://cloud.example.com/remote.php/dav/files/me/pihole
      username: me
      passwordFile: /run/secrets/nextcloud-app-password
  schedule: { type: cron, expression: "0 3 * * *", timezone: Europe/Amsterdam }   # or { type: interval, minutes: 1440 } (max 35791)
  instances: []            # default: all of the site that existed first (none when that site is gone)
  retention: { keepLast: 30, keepDays: 90, keepPreSync: 10 }
  encryption: { passphraseFile: /run/secrets/backup-passphrase }
```

Credentials never reach the browser; the Backups page shows destination ids and targets only.

Use a dedicated bucket prefix or folder for backups; retention and the backup list only look at their own
`<instance>/` folders, but a dedicated place keeps listings fast. An instance name that is already a
lowercase folder-safe name (`pihole1`) is used as is; any other name gets a short hash appended
(`Pi Hole` → `pi-hole-1a2b3c`), so two instances never share a folder. Each archive is named
`<time>-<id>__<reason>.zip` (`.zip.enc` when encrypted). The time has millisecond precision and the
id is random per backup, so two backups never overwrite each other, and retention always keeps the
backup it was run for.

**SMB / NFS**: mount the share on the Docker host (or as a Docker volume with the `cifs`/`nfs` driver) and point a
`local` destination at it — more reliable than an SMB client inside the app.

## Retention

Per destination and instance, the newest `keepLast` regular (manual and scheduled) backups and the newest
`keepPreSync` before-sync backups are kept; with `keepDays`, older ones go too (the newest is always kept).
Retention only deletes files that match the backup naming scheme, and does nothing when a destination's listing
was incomplete.

## Before sync runs

Per sync job (`backup.beforeRun`):

- `auto` (default): when a destination exists, back up the instances the run will change — after planning and
  the deletion limit, before the first write. An instance whose **app password may not export** (Pi-hole only
  allows Teleporter exports for app passwords with `webserver.api.app_sudo` enabled) is skipped with a note in
  the run; a backup that can't be *stored* stops the run.
- `always`: stop the run unless every instance it changes was stored in at least one destination.
- `never`: no backups.

`backup.destinations` limits pre-run backups to some destinations (default: all). Dry runs never back up.

## Restore

Backups page → *Restore…*: choose the instance (the original or another one) and the parts — gravity tables
(default), DHCP leases, and, opt-in, the configuration. Restoring the configuration also restores the web
password and network settings from the backup and can lock Pi-hole Fleet out. Sync jobs act on the restored
state on their next run; disable them first if needed.

**Download** gives the plain Teleporter archive (decrypted if needed), which you can also import through Pi-hole's
own *Settings → Teleporter*.
