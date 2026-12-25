# Sites

A site is a group of Pi-holes that belong together, such as those at one location or of one owner.
Every instance is in one site. (Pi-hole's own *groups* are something else: they decide which lists
apply to which clients.)

With one site, nothing changes: every page and request covers all instances. All instances start in
a site called *Home*, which you can rename.

## Choosing what you see

With several sites, a bar at the top of each page shows which ones you are looking at. It opens on the default
site; tick more in its menu, or choose *Only this*. Pages contact only the Pi-holes of the chosen sites.

With several chosen, a page shows each site in a section of its own, so statistics, clients and differences are never
mixed. The query log and backups show them in one list with the Pi-hole's name. *Sync jobs* and *Activity*
always show every site.

## Making changes

Every change first shows the Pi-holes it goes to, by name and grouped by site, and asks you to confirm. A change to
more than one site, or from one site to another, stands out in that question.

- With one site in view, its Pi-holes start out selected.
- With several in view nothing is selected: you tick the sites or Pi-holes the change is for.
- Comparing pages (syncing entries, *Pi-hole settings*) work within one site, unless comparing across sites is on.

## What sites do

- **Drift** is measured within a site. An entry that only one site has isn't missing in the others. *Also
  compare sites with each other* turns that around; it is off by default.
- **Changes** must say where they go. A request that names no site or instance is refused, and so
  is one that touches several sites or copies between them without saying so. See
  [the API docs](api.md#sites) for the fields.
- **Sync jobs** stay within one site unless *Allow copying between sites* is on.
- **API tokens** are limited to the sites you choose.
- **Backups** of a new site are off until you select its instances under **Admin → Backup settings**.

What you set up while there was one site keeps covering that site only: jobs and backup selections for "all"
instances, and existing API tokens. Choosing another default site doesn't change that. When that
site is gone, they cover nothing until you choose a default site again. If the config
file sets `default` or `original`, set `original` there to an existing site instead.

A stored backup belongs to the Pi-hole it was made of: move that Pi-hole to another site, and its query log and
backups go with it. Backups are recognized by the Pi-hole's name, so another Pi-hole added later under the same
name gets them too: delete them first if that isn't what you want.

A version from before sites doesn't know these limits. Before going back to one, remove the API tokens that are
limited to a site, and list the instances of sync jobs and automatic backups that are for "all". Also remove
tokens with the `sites` scope, in the app and in the config file: a version that doesn't know that scope won't start.

## Setting them up

With `DATA_DIR` set, add, rename and remove sites on the **Pi-hole instances** page. A new instance needs a site
once there are several. Existing ones, also those from the environment, can be moved there.
An API token with the `sites` scope can do the same: see [the API docs](api.md#managing-sites).

A site can be removed when it has no instances, isn't the default or first one, and no API token names it.

An instance that appears in the environment while there are several sites is **unassigned** until you
choose its site: it is no target unless named, and it is compared with nothing.

### In the config file

```yaml
sites:
  default: site-a
  compareAcross: false
  list:
    - { id: site-a, name: Site A }
    - { id: site-b, name: Site B }
instances:
  - { name: pihole-a, url: "http://192.0.2.10", passwordFile: /run/secrets/pihole_a, site: site-a }
  - { name: pihole-b, url: "http://192.0.2.20", passwordFile: /run/secrets/pihole_b, site: site-b }
```

With sites in the config file, that first site is the default at the first start with them. It is
remembered in `DATA_DIR`; set `original: site-a` under `sites` to choose it yourself, or when there is no `DATA_DIR`.

Moving the source of a sync job that lists no instances is refused in the app, because the job would then write to
the other site. In the config file, list the job's `instances` before you change its source's `site`.

Ids are lowercase letters, digits and dashes. The config file wins over the app. The format of
`PIHOLE_INSTANCES` stays `name|url|password`; an instance there keeps the `site` of the YAML entry with the same name.
