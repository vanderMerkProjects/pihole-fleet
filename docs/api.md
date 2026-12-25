# API

Scripts, dashboards and home automation can use Pi-hole Fleet's API with an **API token**.
For example, Home Assistant can turn blocking off for a while, or a script can add domains to
every Pi-hole at once.

The API lives under `/api/v1` and takes tokens only. A browser session doesn't work there,
and a token doesn't work on the app's own pages. The **API docs** page in the app lists every
route, with its scope, parameters and request body. The same description is available as an
OpenAPI 3.1 document at `/api/v1/openapi.json` (with any valid token), for use with any OpenAPI tool.

```bash
curl -H "Authorization: Bearer pft_…" https://fleet.example.com/api/v1/status
```

If a sign-in proxy (Cloudflare Access, Authelia, …) sits in front of the app, it also guards
`/api/v1`. Either let `/api/v1` through to the app, which checks the token itself, or give the
tool the proxy's credentials too, such as a Cloudflare Access service token.

## Scopes

Each token has one or more scopes, and each route needs one of them:

| Scope | Allows |
| --- | --- |
| `read` | Status, stats, diagnosis messages, system information, DHCP leases, network devices and interfaces, the query log, Pi-hole log files, lists, list search, local DNS, the settings diff, sync jobs, the backups list, Unbound and dnsdist stats, activity. |
| `blocking` | Turn blocking on or off, with an optional timer. |
| `entries` | Add, change, enable, delete and sync allow/deny entries, adlists, groups, clients and local DNS records. |
| `settings` | Apply Pi-hole setting changes across instances. |
| `maintenance` | Restart DNS, update gravity, flush the DNS log and network table, delete DHCP leases and network devices, and dismiss diagnosis messages. |
| `sync` | Create, change, delete and run sync jobs. A job can copy lists and settings between Pi-holes, so this is write access. |
| `backups` | Run, download, restore and delete backups, and download Teleporter exports. A restore overwrites a Pi-hole's configuration. |
| `sites` | Add, rename and remove sites, move Pi-holes between them, and choose the default site. Only for tokens that may use all sites. |

Scopes don't include each other: a token that turns blocking off and also reads the status
needs both `blocking` and `read`.

Teleporter exports and backups hold the Pi-holes' secrets, such as password hashes. That is
why downloading them needs `backups`, not `read`.

No token can reach the admin pages: Pi-hole instances, Sign-in, backup and companion settings,
and the API tokens themselves, so a token can never change a token, including itself. Those need a signed-in session. Sites are the exception: see [Managing sites](#managing-sites).

## Sites

With one [site](sites.md), a change without a target applies to every instance. Once there are
several, each change must say where it goes:

- `instances`: a list of instance names, or
- `site`: a site's id or name, or a list of them. All instances of those sites.

A request with neither is refused with `400`; the answer lists the sites. A change that touches more
than one site, or copies from one site to another, is refused too, unless it has `crossSite: true`.
Sync jobs have the same `crossSite` field. Backups may cover several sites without it, because they change nothing.

```bash
curl -H "Authorization: Bearer pft_…" -H "Content-Type: application/json" \
  -d '{"blocking": false, "timer": 300, "site": "site-a"}' https://fleet.example.com/api/v1/blocking
```

`GET /sites` lists the sites with their instances. Reads that cover several instances take
`?site=site-a` (or `?site=site-a,site-b`), and otherwise cover every site the token may use. Drift is
compared within each site.

A sync job in `GET /sync` has `changes`, the instances a run can change, and a `revision`. Send that `revision` with
`POST /sync/jobs/{id}/run` to have the run refused when the job or its instances have changed since.

A token is limited to the sites it was made for: others look as if they don't exist. A token that
names no site, such as one made before there were several, can use only the site that existed first.

### Managing sites

With the `sites` scope a token can do what the *Sites* part of the Pi-hole instances page does:

| Request | Does |
| --- | --- |
| `GET /site-settings` | Every site, which one is the default, and where each is set. |
| `PUT /site-settings` | `{"default": "site-a", "compareAcross": false}`: either or both. |
| `POST /sites` | `{"name": "Site B"}` adds a site; the answer has its `id`. |
| `PUT /sites/{id}` | `{"name": "…"}` renames it. |
| `DELETE /sites/{id}` | Removes an empty site that nothing refers to. |
| `PUT /instances/{name}/site` | `{"site": "site-b"}` moves a Pi-hole. |

Such a token must be for all sites (`sites: all` in the config file), because moving a Pi-hole changes what tokens
limited to a site can reach. When the site that existed first is gone, the default site can only be chosen on that page:
it then also takes over what belonged to the old one. These routes exist only when `DATA_DIR` is set, and what the config file sets can't be changed.

## Making tokens

### In the app

When the app stores its settings (`DATA_DIR` is set), make tokens on the **API tokens** page.
Pick a name, the scopes, the sites (once there are several), and when the token expires (30 days, 90 days, a year or never). The
token appears once, when it is made: copy it then. The app keeps only a SHA-256 hash of it.

**Edit** changes the name, scopes and sites of a token. Its value stays the same, so nothing that uses it
needs an update, and it isn't shown again. The change counts from the next request. Added scopes and
sites are listed for you to confirm first. The end date can't be changed.

**Replace token** gives it a new value, shown once, for when the old one has leaked. The old value stops at once;
the name, scopes, sites and end date stay.

A new site is never added to a token that names its sites. Only a token for all sites covers new ones: one with
the `sites` scope, or with `sites: all` in the config file. When you take the `sites` scope away, the token keeps
the sites there are at that moment unless you choose others.

Removing a token stops it at once. The page also shows when each token was last used since the
app started.

### In the config file

Tokens can also go in the YAML file (`CONFIG_FILE`), by their hash:

```yaml
api:
  tokens:
    - name: home-assistant
      scopes: [read, blocking]
      sites: [site-a]          # site ids, or `all`; only needed with several sites
      sha256: "3f1c…"          # 64 hex characters, in quotes
      expires: "2027-12-31T00:00:00Z"   # optional
```

Make a token and its hash with:

```bash
docker run --rm ghcr.io/vandermerkprojects/pihole-fleet node dist/server/new-token.js
```

It prints the token, to give to the tool that uses it, and its hash for the config file. Put the
hash in quotes: YAML would read a hash of only digits as a number. For a token you already have, pass it as an argument to get its hash.

A token in the config file wins over one made in the app with the same name (names are compared
ignoring case). The app lists it as set by the config file and can't change or remove it.

## Errors

| Status | Meaning |
| --- | --- |
| `400` | An invalid request, such as an unknown instance or site, or no target while there are several sites. |
| `401` | No token, a token the app doesn't know, or an expired one. |
| `403` | The token lacks the scope the route needs. |
| `404` | No such route (also for the admin routes, which aren't part of the API). |

Errors come back as JSON: `{"error": "…"}`.

## Activity log

Changes of the tokens themselves show who made them, with the scopes and sites before and after.

Changes made with a token appear in the activity log as `token:<name>`, so you can see which
tool did what.

## Stability

The API serves the same routes as the app's own pages, so a route's request and answer can
change between versions. Check the API docs page after an upgrade.
