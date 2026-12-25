# Pi-hole Fleet

One web UI for several **Pi-hole v6** instances. Add an allow/deny entry, adlist,
group, client or local DNS record once and it lands on every Pi-hole. See where
your instances have drifted apart and fix it from a preview. Compare all settings
side by side, and get combined statistics.

It runs as a single container and talks to each Pi-hole over its REST API. Nothing
needs to be installed on the Pi-holes.

## Features

- **Allow / deny domains, adlists, groups and clients.** Each page is a matrix with
  one column per instance. A row shows whether that instance has the entry (✓),
  lacks it (✗), or has it with a different comment, group or enabled state (≠).
  - Add one or many entries to all instances or a chosen subset.
  - Edit, enable/disable or delete entries across instances.
  - **Sync** selected rows from a source instance, with a preview of what each target
    gains, changes and loses.
  - Groups are matched by **name**, since group ids differ per instance. Missing
    groups can be created on the fly.
- **Local DNS.** `dns.hosts` and CNAME records get the same matrix, add, sync and
  delete actions.
- **Pi-hole settings.** Every Pi-hole setting is compared across instances, and any setting can be changed.
  - Use one instance's value for the others, or set a value on the instances you pick: **Set a setting…**
    finds any setting, including ones that are the same everywhere. Enum settings offer their
    values, and Pi-hole's default is one click away.
  - Typed-in values are checked against the setting (kind of value, whole numbers, enum values)
    before anything is written. Changes are previewed first, and failed instances can be retried.
  - Changes that restart the resolver run one instance at a time, waiting until each
    answers again.
  - Instance-specific keys (interface, ports, paths, TLS) are hidden by default.
    Password hashes and other secrets are redacted and never copied.
  - Settings locked by `FTLCONF_*` environment variables are flagged.
  - Guided **DNS**, **DHCP** and **Privacy** forms, like Pi-hole's own Settings pages: upstream
    servers (Pi-hole's providers as checkboxes, plus custom ones), conditional forwarding, DNSSEC,
    the listening mode and rate limiting; the DHCP server, its range, router, lease time, IPv6
    (SLAAC + RA) and static leases; the privacy level, query logging and how long history is kept.
    A form starts from one instance's values, marks where the instances differ, and applies only
    what you change, through the same preview as above.
- **Sites.** Pi-holes at different locations, or of different owners, can be grouped into sites.
  Drift is then measured within each site, and a change never reaches another site by accident.
  See [docs/sites.md](docs/sites.md).
- **Dashboard.** Combined statistics, with ranges of 24 h (live) or 7, 30 or 90 days
  (long-term database):
  - queries, blocked and percentage;
  - top domains, top blocked domains, top clients, upstreams and query types;
  - a history chart, combined or split per instance;
  - client activity: queries over time of the busiest clients, matched by address across
    instances.

  Each instance also gets a status card (blocking, version, gravity age, diagnosis
  messages), and blocking can be toggled on all instances.
- **Diagnosis messages.** Pi-hole's diagnosis messages of every instance in one list, as on
  Pi-hole's own Tools → Pi-hole diagnosis page, each of which can be dismissed.
- **Network and interfaces.** As on Pi-hole's Tools → Network and Tools → Interfaces pages:
  - the devices each Pi-hole has seen (hardware address, vendor, IP addresses and names, first
    seen, last query, number of queries) in one table, each of which can be deleted;
  - per Pi-hole, its default gateway and interfaces with addresses, link state and traffic.
- **System**, as on Pi-hole's Settings → System page, side by side for all instances: host,
  CPU, load, memory, temperature, uptime, Pi-hole/FTL/web versions, DNS cache, DNS replies and
  DHCP counters, with DNS restart and flushing the DNS log or network table.
- **DHCP leases**: the active leases of every instance in one list, each of which can be deleted.
- **Search lists.** Which allow/deny entries, regexes and adlists of each Pi-hole match a
  domain, as on Pi-hole's own Tools → Search Lists page, optionally as a partial match, with
  links to the matching entries. Other pages can link to it with `/search?domain=…`.
- **Query log.** The queries of all Pi-holes merged into one log, or of one Pi-hole on its own:
  - filters on domain, client, blocked or allowed, upstream, status and query type
    (Pi-hole's own filters, with `*` as a wildcard);
  - live mode, refreshed every 2 seconds;
  - older queries page by page; with a time range (last hour, 24 hours, 7 or 30 days, or custom),
    on into each Pi-hole's long-term database once its in-memory queries run out;
  - which allow/deny entry, regex or adlist blocked or allowed each query, linked to it;
  - Allow / Deny per row: adds an exact entry to the Default group, on the row's Pi-hole or all.
- **Scheduled sync** (replaces tools like nebula-sync): jobs that run one-way from a source, two-way, or as
  a full Teleporter copy, on an interval, a cron schedule or on demand, with dry runs. Choose which list
  types and settings to sync with include/exclude patterns, how deletions and conflicts are handled, a
  deletion limit that stops runaway runs, and whether gravity runs afterwards. See
  [docs/sync.md](docs/sync.md), including a migration table from nebula-sync.
- **Backups**: Teleporter backups on demand, on a schedule, and automatically before a sync run changes
  anything, to a local folder (mount SMB/NFS/USB), S3 or S3-compatible storage, or WebDAV. Optional encryption,
  retention, download and selective restore; destinations, schedule and retention can be set on the Backup
  settings page. See [docs/backups.md](docs/backups.md).
- **Unbound and dnsdist stats** (optional): queries, cache hit rate, latency, errors and dnsdist
  backends for the resolvers and load balancers next to your Pi-holes, with a history chart. Each
  endpoint is read directly from its `/metrics` page or from Prometheus, and can serve one Pi-hole,
  several, or the whole fleet. Set them up on the Unbound & dnsdist settings page or in the config
  file. See [docs/companions.md](docs/companions.md).
- **Tools.**
  - Teleporter backup download per instance.
  - Gravity update on all instances, with streamed output.
  - Rolling DNS restart.
  - Tail log files: the dnsmasq, FTL or web server log of one Pi-hole, followed live, as on
    Pi-hole's own Tools → Tail log files page.
- **API** with tokens for scripts and home automation: read-only tokens, or tokens that may also
  toggle blocking, change lists, run sync jobs or make backups. An API docs page and an OpenAPI
  document describe every route. See [docs/api.md](docs/api.md).
- **Activity log** of every change, kept in the UI and written to stdout as JSON.
- **Login.** Any combination of a local admin account, **OpenID Connect SSO**
  (Authentik, Authelia, Keycloak, Google, …) and **Cloudflare Access**, set up on
  the app's Sign-in page or with environment variables.

## Quick start

```bash
docker run -d --name pihole-fleet -p 8080:8080 --stop-timeout 120 \
  -v pihole-fleet:/data \
  ghcr.io/vandermerkprojects/pihole-fleet:latest

docker logs pihole-fleet   # shows the one-time setup code
```

Open http://localhost:8080 and enter the setup code from the log. Choose a password
(or no sign-in, when another layer such as Cloudflare Access already protects the
app), then add your Pi-holes on the **Pi-hole instances** page. Single sign-on and
Cloudflare Access can be added on the **Sign-in** page.

The setup page only appears while nothing is configured: no sign-in method in the
environment and no stored settings. The settings are stored in
`/data/app-settings.json` (readable by the owner only), so keep `/data` on a volume.

### Configuring with environment variables

Everything on the Sign-in and Pi-hole instances pages can also be set with
environment variables, for example to keep the configuration in a Compose file:

```bash
# 1. Hash an admin password
docker run --rm -it ghcr.io/vandermerkprojects/pihole-fleet node dist/server/hash-password.js

# 2. Run it
docker run -d --name pihole-fleet -p 8080:8080 --stop-timeout 120 \
  -v pihole-fleet:/data \
  -e PIHOLE_INSTANCES='primary|http://192.168.1.2|app-pw-1,secondary|http://192.168.1.3|app-pw-2' \
  -e ADMIN_PASSWORD_HASH='$argon2id$…' \
  -e SESSION_SECRET="$(openssl rand -hex 32)" \
  ghcr.io/vandermerkprojects/pihole-fleet:latest
```

The environment wins: a sign-in method or instance set there is shown read-only in
the app, per method and per instance name. For Compose, see
[`docker-compose.yml`](docker-compose.yml) and [`.env.example`](.env.example).

**Locked out?** Set `ADMIN_PASSWORD_HASH` (and `SESSION_SECRET`) in the environment and
restart: that login works whatever the app has stored. Sign in, fix the Sign-in page,
then remove the variables again. Deleting `/data/app-settings.json` starts the setup
again, but also forgets the instances added in the app.

### Behind Traefik (e.g. Portainer)

[`deploy/docker-compose.traefik.yml`](deploy/docker-compose.traefik.yml) runs the published image
behind an existing Traefik with the Docker provider. In Portainer: *Stacks → Add stack → Repository*,
compose path `deploy/docker-compose.traefik.yml`, then set the variables listed at the top of that
file (image, router rule, Traefik network, cert resolver) plus the app settings from `.env.example`
as stack environment variables.

- Test a pull request with `PF_IMAGE=ghcr.io/vandermerkprojects/pihole-fleet:pr-<number>`.
- To build from source instead, add [`deploy/docker-compose.build.yml`](deploy/docker-compose.build.yml)
  (Portainer: *Additional paths*). Building doesn't work through a Portainer **agent** environment;
  build on the host with `docker build -t pihole-fleet:local https://github.com/vanderMerkProjects/pihole-fleet.git#main`
  and set `PF_IMAGE=pihole-fleet:local`, `PF_PULL_POLICY=never`.

### Pi-hole side

- **Create an app password on each Pi-hole** and use it on the Pi-hole instances page or in `PIHOLE_INSTANCES`: Settings → Web interface / API → *Configure app password*. The main admin password works too.
- **Enable `webserver.api.app_sudo` for settings and backups.** With an app password, Pi-hole allows
  list changes without it, but not settings changes or Teleporter exports (backups, the Tools download,
  Teleporter sync): Settings → All settings → Webserver and API. Without it, the settings page still shows
  the diff, and backups skip that instance with a note.
- **Use an `http://` LAN URL or a valid certificate.** For a self-signed HTTPS
  certificate, tick *Accept a self-signed TLS certificate* for that instance, or set
  `insecureTls: true` for it in the YAML config.

## Configuration

Everything is configured through environment variables, optionally combined with a
YAML file (`CONFIG_FILE`, see [`config.example.yml`](config.example.yml)). Secrets
also accept a `_FILE` variant, for example `SESSION_SECRET_FILE` or
`ADMIN_PASSWORD_HASH_FILE`.

| Variable | Purpose |
| --- | --- |
| `PIHOLE_INSTANCES` | `name\|url\|password,…` (the same format as other homelab tools). Passwords containing a comma go in the YAML file instead. |
| `CONFIG_FILE` | Optional YAML file with `instances`, `sites` (see [docs/sites.md](docs/sites.md)), `settingsDiff.ignore`, sync jobs, backups, Unbound/dnsdist endpoints (`companions`) and API tokens (`api.tokens`, see [docs/api.md](docs/api.md)). |
| `BASE_URL` | The public URL. Used for the OIDC redirect; an `https://` URL also turns on `Secure` cookies. |
| `PORT` | The listen port (default `8080`). |
| `SESSION_SECRET` | Required for local and OIDC login set in the environment; at least 32 characters. With `DATA_DIR`, the app otherwise generates one and stores it. |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH` | Local login. `ADMIN_PASSWORD_HASH` is an argon2id hash from `hash-password.js`. In Docker Compose files and Portainer stack variables, double every `$` (`$$argon2id$$…`); `hash-password.js` prints that form too. |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | OIDC SSO. Register the redirect URI `<BASE_URL>/auth/oidc/callback`. |
| `OIDC_ALLOWED_EMAILS`, `OIDC_ALLOWED_GROUPS`, `OIDC_GROUPS_CLAIM` | Restrict SSO logins. `OIDC_ALLOWED_EMAILS` lists the allowed values of the `OIDC_ALLOWLIST_CLAIM` claim (emails by default). |
| `OIDC_ALLOWLIST_CLAIM` | The claim `OIDC_ALLOWED_EMAILS` is matched against (default `email`). `email` only matches when the provider marks it verified (`email_verified: true`). Any other claim, such as `preferred_username`, `upn`, `oid` or a custom one, is matched as the provider sends it, without a verified check: `preferred_username` and `upn` ignoring case, `oid` and custom claims exactly. See [Microsoft Entra ID](#microsoft-entra-id). |
| `OIDC_ACCEPT_STRING_EMAIL_VERIFIED` | Also accept `email_verified` sent as the string `"true"` (some providers, e.g. AWS Cognito). |
| `PF_PORT`, `COOKIE_SECURE` | Compose only: host port (the container listens on 8080), and forcing `Secure` cookies (default: from `BASE_URL`; on in the Traefik compose). |
| `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` | Cloudflare Access JWT verification. |
| `AUTH_DISABLED=true` | No login, for use only behind another auth layer. Writes still need the CSRF token. Not allowed together with a sign-in method (the app refuses to start). |
| `SETTINGS_DIFF_IGNORE` | Extra glob patterns to hide from the settings diff (e.g. `dhcp.*`). |
| `TRUST_PROXY` | Express `trust proxy` (default: off). Set to your reverse proxy's address or CIDR so login rate limiting sees real client IPs. Needed behind a proxy on the internet: see [Facing the internet](SECURITY.md#facing-the-internet). |
| `UPDATE_CHECK=false` | Don't ask GitHub whether there is a newer version. By default the app asks at most twice a day, and only while someone uses it (again after an hour when GitHub didn't answer); the menu shows the result. |
| `PIHOLE_TIMEOUT_MS` | Per-request timeout to the Pi-holes (default 15000). |
| `PROMETHEUS_URL` | The Prometheus server for Unbound and dnsdist endpoints read from Prometheus (wins over `companions.prometheus.url`). The endpoints go in the YAML file or on the Unbound & dnsdist settings page; see [docs/companions.md](docs/companions.md). |
| `DATA_DIR` | Where the settings made in the app, sync jobs, two-way sync state and run history are stored (the image uses `/data`; mount a volume). Without it, sign-in, instances and backup settings can only come from the environment, sync jobs only from the config file, and two-way sync is unavailable. |
| `PIHOLE_CONCURRENCY` | Parallel API calls per Pi-hole (default 4). |
| `STATS_TOP_DEPTH` | Entries read per instance to build the combined top lists (default 100). |
| `HEALTH_TIMEOUT_SECONDS`, `HEALTH_PROBE_NAME` | How long to wait for an instance after a restart (default 60) and the name its DNS check resolves when `dnsAddress` is set (default `pi.hole`). |
| `LOGIN_MAX_ATTEMPTS`, `LOGIN_WINDOW_MINUTES` | Failed logins allowed per client per window (default 10 per 15 minutes); that client alone then waits. |
| `LOGIN_CHECKS_PER_MINUTE`, `LOGIN_MAX_CONCURRENT` | Fleet-wide throttle on password checks (default 30 per minute, 4 at once); excess attempts get a short "try again" instead of a lockout. |
| `AUDIT_LOG_SIZE`, `SYNC_RUN_HISTORY` | Activity entries kept in memory (default 200) and sync runs kept on disk (default 100). |

Every tunable can also be set in the YAML file's `limits:` block (see `config.example.yml`); environment
variables win.

Without any sign-in method and without `DATA_DIR`, the app refuses to start. With
`DATA_DIR`, it starts the first-run setup instead (see [Quick start](#quick-start)).

### Microsoft Entra ID

Entra ID never sends `email_verified`, so an allowlist matched on the email lets
nobody in (the Sign-in page and the startup log warn about this). Match it on
another claim instead, on the Sign-in page ("Match allowed accounts on") or with
`OIDC_ALLOWLIST_CLAIM`:

- `oid` (recommended): the account's object ID, which never changes and is
  never given to another account (the user's Object ID in the Entra admin
  center; Entra sends it with the `profile` scope, which the default scopes
  include). An object ID belongs to one tenant, so use the tenant-specific
  issuer `https://login.microsoftonline.com/<tenant-id>/v2.0`, never `common`
  or `organizations`. The session and activity log then show the user as
  `me@contoso.com (<object-id>)`.
- `preferred_username`: easier to read, but Microsoft documents it as mutable
  and not for authorization decisions. A renamed account loses access, and a
  name later given to another account lets that account in until the list is
  updated. It is usually the user principal name, but can also be an email
  address or phone number, so list the value Entra actually sends. Only for a
  single-tenant app whose names you don't reuse; remove departed users from
  the list.

```env
OIDC_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0
OIDC_ALLOWLIST_CLAIM=oid
OIDC_ALLOWED_EMAILS=<object-id>,<object-id>
```

Groups (`OIDC_ALLOWED_GROUPS` with the group object IDs, after adding a groups
claim to the token) and Entra's "Assignment required" on the enterprise app work
as well.

## Development

```bash
npm install
npm run dev:piholes   # two throwaway Pi-holes on :8091/:8092 (Docker)
cp .env.example .env  # or export variables; see below
PIHOLE_INSTANCES='dev1|http://localhost:8091|fleet-dev-password,dev2|http://localhost:8092|fleet-dev-password' \
  AUTH_DISABLED=true npm run dev   # API on :8080, UI with hot reload on :5173

npm run lint && npm run typecheck && npm test
npm run test:integration          # against the dev Pi-holes; never against real ones
```

## License

MIT. Pi-hole® is a registered trademark of Pi-hole LLC. This project is not
affiliated with or endorsed by Pi-hole LLC.
