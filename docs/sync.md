# Scheduled sync

A **sync job** keeps Pi-hole instances in step: allow/deny domains, adlists, groups, clients, local DNS
records, CNAME records and (optionally) settings. Jobs run on a schedule or when you click **Run now**,
and every job can be tried as a **dry run** that reports what would change without writing anything.

Create jobs on the **Sync jobs** page (needs `DATA_DIR`), or define them in the YAML config file
(`sync.jobs`, shown read-only in the UI). Run history is kept in `DATA_DIR`.

## Modes

| Mode | What it does | Good for |
| --- | --- | --- |
| `one-way` | Targets mirror the source. Changes made on a target are overwritten on the next run. | A primary you edit, replicas you don't. |
| `two-way` | Every instance's changes since the last run spread to the others. | Editing on whichever Pi-hole is at hand. |
| `teleporter` | Exports a Teleporter archive from the source and imports the selected parts on each target. | A full copy of gravity tables (or everything). |

### How two-way decides

Two-way remembers what every instance held after the last successful run (stored in `DATA_DIR`) and
compares each instance with it:

- **Changed on one instance only** → that change wins, whatever the conflict rule says.
- **Changed differently on several instances** → the conflict rule picks: `newest` (Pi-hole's
  modification time; DNS records have none, so they fall back to the preference order) or `prefer`
  (the first instance in `preference`).
- **Deleted on one instance, unchanged elsewhere** → deleted everywhere (unless `deletions: never`).
- **Deleted on one instance, edited on another** → the edit wins and the entry comes back.
- **First run, or a new instance** → its entries are added, but its missing entries are never treated
  as deletions.
- **An instance that missed runs** (unreachable, with `requireAllReachable: false`) is compared with what
  it held at its own last run. What it still holds unchanged is out of date, not an edit: the fleet's
  later edits and deletions reach it when it is back. Its own changes made meanwhile still spread; one
  that collides with a fleet edit of the same entry goes through the conflict rule, and its deletion of
  an entry the fleet edited meanwhile doesn't propagate.
- **An instance that kept only a small part of the last synced state** (reflashed, recreated container,
  restored from an old backup) is treated as *reset* the same way: it gets everything back and deletes
  nothing elsewhere. That's when it kept `resetBelow` (default 20%) or less of a resource that had at
  least `resetMinEntries` (default 3) entries. The run says so in its message. To remove many entries at
  once, delete them through Pi-hole Fleet (on all instances), not on one Pi-hole.

The state is saved per kind of entry after its writes all succeeded, so a failed write — including a
deletion Pi-hole didn't carry out, which is checked by reading back — is simply retried next time (a
problem with settings or gravity doesn't hold the lists back).

## Safety

- **Deletion limit**: a run that would delete more than `maxCount` entries in total (all kinds together), or more than
  `maxFraction` of an instance's entries of one kind, or *all* of them (unless `allowWipe`), stops
  before writing anything. The fraction and "all" checks start at `fractionFloor` deletions (default 3),
  so removing the last entry or two of a tiny list isn't blocked. Default: `maxFraction: 0.5`.
- **Unreachable instances**: every instance the job reads — targets, the source, the settings source —
  is contacted before anything is written (Teleporter jobs included). With `requireAllReachable: true`
  (default) the run is skipped when any can't be read; set it to `false` to sync the reachable ones. An
  unreachable source always skips the run; an unreachable settings source fails the settings part.
- **One thing at a time**: sync runs, settings changes and DNS restarts never overlap. DNS records and
  settings are written one instance at a time, waiting until each answers again. When an instance
  doesn't come back (or its write fails), the rest of the run writes no more DNS records or settings,
  and group removals wait on any instance where other changes failed.
- **Gravity**: when adlists changed but the gravity update failed, it is retried on the next run.
- **Broken jobs**: a job saved in the UI that no longer fits the configuration (for example an instance
  was renamed) is kept and marked, but not scheduled or run until you fix or delete it.
- **Sites**: a job that would copy between [sites](sites.md) can't be saved or run without `crossSite: true`.
  Moving an instance to another site stops the jobs that would then cross sites, until you change them.
- **Settings are opt-in per key**: settings sync copies only the settings matching its `include`
  patterns (none if empty). Password hashes and other secrets, settings locked by `FTLCONF_*` environment
  variables, the instance-specific keys of the settings-diff ignore list, and the local DNS / CNAME record
  arrays (synced as their own resources) are never written by it.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `id` | — | YAML only: lowercase letters, digits and dashes. |
| `name` | — | Shown in the UI and the activity log. |
| `enabled` | `true` | Disabled jobs don't run on their schedule (Run now still works). |
| `mode` | — | `one-way`, `two-way` or `teleporter`. |
| `source` | — | Source instance (one-way, teleporter). |
| `instances` | all | Targets (one-way, teleporter) or participants (two-way). With several [sites](sites.md), empty means all of the source's site (two-way: of the site that existed first). |
| `crossSite` | `false` | Allow the job to copy between sites. |
| `schedule` | manual | `{type: manual}`, `{type: interval, minutes: 15}` or `{type: cron, expression: "*/15 * * * *", timezone: Europe/Amsterdam}`. |
| `resources.<kind>` | all on | `groups`, `domains`, `lists`, `clients`, `dnsHosts`, `dnsCnames`: `true`/`false` or `{include: [...], exclude: [...]}`. |
| `deletions` | `propagate` | `never` only adds and updates. |
| `conflict` | `newest` | Two-way: `newest` or `prefer`. |
| `preference` | instance order | Two-way tie-breaker / preferred order. |
| `deletionLimit` | `{maxFraction: 0.5}` | `maxCount`, `maxFraction` (0–1), `fractionFloor` (3), `allowWipe` (false); two-way reset detection `resetBelow` (0.2, 0 = off) and `resetMinEntries` (3). |
| `settings` | off | `{enabled, source, include, exclude}` — always one-way from `source` (default: the job source) to the job's targets; copies only settings matching `include`, which must name at least one. |
| `teleporter` | gravity tables only | `{config, dhcpLeases, gravity: {group, adlist, adlist_by_group, domainlist, domainlist_by_group, client, client_by_group}}`. |
| `gravity` | `on-adlist-change` | Update gravity afterwards: `never`, `on-adlist-change`, `always`. |
| `requireAllReachable` | `true` | Skip the run if any instance is unreachable. |

**Filter keys** (patterns with `*` and `?`): domains `type/kind/domain` (e.g. `deny/exact/*.ads.com`,
`allow/regex/*`), adlists `type/address` (e.g. `block/https://*`), groups and clients by name/address,
DNS records by host name, CNAME records by alias. Settings by path (e.g. `dns.upstreams`, `dns.*`).

Group assignments travel with their entries and are matched by **name**; missing groups are created.

## Examples

```yaml
sync:
  jobs:
    # A primary you edit, replicas that follow every 15 minutes.
    - id: primary-to-replicas
      name: Primary → replicas
      mode: one-way
      source: primary
      schedule: { type: cron, expression: "*/15 * * * *", timezone: Europe/Amsterdam }
      settings: { enabled: true, include: ["dns.upstreams", "dns.dnssec", "dns.blocking.*"] }

    # Edit lists anywhere; local DNS stays per instance.
    - id: lists-two-way
      name: Lists, two-way
      mode: two-way
      schedule: { type: interval, minutes: 10 }
      resources: { dnsHosts: false, dnsCnames: false }
      deletionLimit: { maxCount: 50 }

    # Nightly full gravity copy, without touching configuration.
    - id: nightly-gravity
      name: Nightly gravity copy
      mode: teleporter
      source: primary
      schedule: { type: cron, expression: "30 3 * * *" }
```

## Moving from nebula-sync

Stop nebula-sync before the first real run of a job on the same instances, so the two don't fight.
Try the job as a dry run first.

| nebula-sync | Pi-hole Fleet job |
| --- | --- |
| `PRIMARY`, `REPLICAS` | instances in `PIHOLE_INSTANCES`; `mode: one-way`, `source: <primary>`, `instances: [<replicas>]` |
| `CRON` | `schedule: { type: cron, expression: ... }` |
| `FULL_SYNC=true` | `mode: teleporter` with `teleporter.config: true` (copies everything, including the web password — see the warning in the UI) |
| `RUN_GRAVITY=true` | `gravity: always` (default `on-adlist-change` only runs it when adlists changed) |
| `SYNC_GRAVITY_GROUP` | `resources.groups` |
| `SYNC_GRAVITY_AD_LIST` (+ `_BY_GROUP`) | `resources.lists` (group assignments are always included) |
| `SYNC_GRAVITY_DOMAIN_LIST` (+ `_BY_GROUP`) | `resources.domains` |
| `SYNC_GRAVITY_CLIENT` (+ `_BY_GROUP`) | `resources.clients` |
| `SYNC_CONFIG_DNS` (+ `_INCLUDE`/`_EXCLUDE`) | `settings: { enabled: true, include: ["dns.*"] }`; local DNS and CNAME records are the `dnsHosts` / `dnsCnames` resources |
| `SYNC_CONFIG_DHCP`, `_NTP`, `_RESOLVER`, `_DATABASE`, `_MISC`, `_DEBUG` | `settings.include: ["dhcp.*", "ntp.*", "resolver.*", "database.*", "misc.*", "debug.*"]` |
| `SYNC_GRAVITY_DHCP_LEASES` | `mode: teleporter` with `teleporter.dhcpLeases: true` |

Things Pi-hole Fleet adds: two-way sync, per-entry include/exclude filters, dry runs, deletion limits,
a per-run history, and settings sync that never copies secrets or instance-specific keys.
