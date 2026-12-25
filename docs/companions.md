# Unbound and dnsdist stats

Many Pi-hole setups run [Unbound](https://nlnetlabs.nl/projects/unbound/) as the recursive
resolver behind Pi-hole, and some put [dnsdist](https://dnsdist.org/) in front of it as a load
balancer. Pi-hole Fleet can show their stats on an **Unbound & dnsdist** page, next to the
Pi-holes they serve. The page only appears once at least one endpoint is set up.

Each endpoint is read in one of two ways:

- **Directly** (`scrape`): the app reads the `/metrics` page once a minute. It keeps the
  charted values (queries, cache hits, latency) for the last 24 hours in memory, so the
  history starts over when the app restarts.
- **From Prometheus** (`prometheus`): when the page is open, the app asks your Prometheus
  server. History comes from Prometheus, up to 7 days.

You can mix the two. For example, read one Unbound from Prometheus and another that Prometheus
doesn't scrape directly.

## What is shown

| | Unbound ([unbound_exporter](https://github.com/letsencrypt/unbound_exporter)) | dnsdist (built-in `/metrics`) |
| --- | --- | --- |
| Charted | queries, cache hit rate, recursion time | queries, cache hit rate, latency (last 1000 queries) |
| Also | prefetches, SERVFAIL and NXDOMAIN answers, queries waiting, cache memory, uptime | SERVFAIL answers, dropped queries, backend timeouts, memory, uptime, version |
| Backends | — | each downstream server: state, queries, latency |

A metric that your exporter or version doesn't report shows as "—".

Rates show per second, or per minute below one a second.

The exporter must read Unbound's counters without resetting them, or the app and Prometheus would
each see only part of the queries. To check, look at `unbound_time_elapsed_seconds` on its
`/metrics` page: it should keep growing, not drop back to a few seconds after each read.

Recursion time is the average time Unbound took to answer queries that weren't in its cache. With
little traffic, a single slow lookup can raise it for a while.

## Configuration

When the app stores its settings (`DATA_DIR` is set), the **Unbound & dnsdist settings** page
adds, edits and removes endpoints and sets the Prometheus server. Each save reads the endpoint
first: it must answer with the kind's metrics. Credentials entered there are stored in
`DATA_DIR/app-settings.json` (owner-only) and shown only as set. A credential left empty on an
edit is kept, but only while the URL stays on the same server and the header or user name stays
the same. An endpoint keeps its name, since its history goes with it.

The page shows whether the Prometheus server answers, and lists the Unbound and dnsdist targets found
in it by their `job` and `instance` labels. **Add** next to one fills in an endpoint for it. Nothing
from Prometheus shows on the stats page until an endpoint reads it.

Endpoints and the Prometheus server can also be set in the YAML file (`CONFIG_FILE`) under
`companions:`. These are read-only on the page, and they win over one stored in the app with
the same name (for the Prometheus server: over the stored one). An endpoint from the YAML file
can read from a Prometheus server set on the page. While no server is set, endpoints that read from
Prometheus show an error instead of stats.

```yaml
companions:
  # Only needed for `prometheus:` endpoints. PROMETHEUS_URL in the environment wins.
  prometheus:
    url: http://prometheus:9090
    # auth: { header: Authorization, valueFile: /run/secrets/prometheus-token }
  endpoints:
    - name: unbound-a
      kind: unbound
      instances: [pihole-a]            # the Pi-holes it serves; leave out for the whole fleet
      scrape:
        url: http://192.0.2.10:9167/metrics
    - name: unbound-b
      kind: unbound
      instances: [pihole-b]
      prometheus:
        labels: { job: unbound, instance: "192.0.2.20:9167" }
    - name: dnsdist
      kind: dnsdist
      instances: [pihole-a, pihole-b]  # one endpoint can serve several Pi-holes
      scrape:
        url: http://192.0.2.10:8083/metrics
        auth: { header: X-API-Key, valueFile: /run/secrets/dnsdist-api-key }
```

- **`name`**: shown on the page; unique.
- **`kind`**: `unbound` or `dnsdist`.
- **`instances`**: the Pi-hole instance names the endpoint serves. Choosing a Pi-hole at the
  top of the page shows only its endpoints and those that serve the whole fleet.
- **`scrape`**: `url` of the `/metrics` page. Optional `auth` and `insecureTls: true` (to accept
  a self-signed certificate).
- **`prometheus.labels`**: label values that select the endpoint's series in Prometheus. The
  usual pair is `job` and `instance`, as in your Prometheus targets. Only exact matches are
  supported.

`auth` is one of:

- `{ header: X-API-Key, value: … }` or `valueFile: /path`: sends that header. dnsdist's `/metrics`
  accepts its API key this way (or the webserver password with Basic auth), unless
  `statsRequireAuthentication` is turned off.
- `{ username: …, password: … }` or `passwordFile: /path`: HTTP Basic.

Credentials never reach the browser. They are also kept out of error messages.

Requests don't follow redirects, so a credential is never sent on to another host. Use the
final URL.

## When an endpoint shows an error

| Message | Likely cause |
| --- | --- |
| *closed the connection without answering* | The service's access list doesn't allow the app's host. dnsdist's webserver only answers addresses in its `webserver` ACL: add the app's address (or its Docker network). |
| *refused the connection* | Wrong port, or the exporter isn't published on the host. |
| *asks for credentials* | Set `auth`. For dnsdist: an API key in an `X-API-Key` header, or the webserver password with Basic auth. |
| *doesn't look like … /metrics page* | The URL answers, but not with the expected metrics (wrong path or port). |
| *Prometheus has no data for …* | No series match the labels: compare them with the target's labels in Prometheus (Status → Targets). |
| *Prometheus can't scrape this target (up = 0)* | Prometheus has the target, but its last scrape failed. |
| *The exporter runs, but can't reach Unbound* | `unbound_up` is 0: the exporter can't reach Unbound's control socket or port. |
