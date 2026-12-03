// Companion services (Unbound, dnsdist) whose stats the app shows next to
// the Pi-holes. Optional: without `companions:` in the config file nothing
// is collected.
//
// YAML:
//   companions:
//     prometheus:                       # only needed for `prometheus:` endpoints
//       url: http://prometheus:9090
//       auth: { header: Authorization, valueFile: /run/secrets/prometheus-token }
//     endpoints:
//       - name: unbound-a
//         kind: unbound
//         instances: [pihole-a]          # the Pi-holes it serves; [] = the whole fleet
//         scrape: { url: http://192.0.2.10:9167/metrics }
//       - name: dnsdist-a
//         kind: dnsdist
//         instances: [pihole-a, pihole-b]
//         prometheus: { labels: { job: dnsdist, instance: "192.0.2.10:9101" } }
//
// `auth` is either { header, value | valueFile } (e.g. X-API-Key for dnsdist)
// or { username, password | passwordFile } (HTTP Basic). PROMETHEUS_URL in
// the environment wins over companions.prometheus.url.

import { z } from 'zod';
import { own } from '../../shared/safe.js';
import type { CompanionKind } from '../../shared/types.js';
import { secretValue } from '../secrets.js';

export interface HttpTarget {
  url: string;
  // Sent with every request; never shown in the app.
  headers: [string, string][];
  insecureTls: boolean;
  // The credentials in `headers`, to take out of error messages.
  secrets: string[];
}

export type CompanionSource =
  | ({ type: 'scrape' } & HttpTarget)
  // Label matchers (exact values) that select the endpoint's series.
  | { type: 'prometheus'; labels: [string, string][] };

export interface CompanionEndpoint {
  name: string;
  kind: CompanionKind;
  instances: string[];
  source: CompanionSource;
}

export interface CompanionsConfig {
  prometheus: HttpTarget | null;
  endpoints: CompanionEndpoint[];
}

export const NO_COMPANIONS: CompanionsConfig = { prometheus: null, endpoints: [] };

// Prometheus label names; values are quoted and escaped when queries are built.
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
// RFC 7230 token, for a header name.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const httpUrl = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), 'Use an http:// or https:// URL')
  .refine((u) => {
    try {
      const p = new URL(u);
      return !p.username && !p.password;
    } catch {
      return false;
    }
  }, 'Put credentials in `auth`, not in the URL');

const authSchema = z.union([
  z.object({
    header: z.string().regex(HEADER_NAME, 'Not a valid header name'),
    value: z.string().optional(),
    valueFile: z.string().optional(),
  }),
  z.object({
    username: z.string().min(1),
    password: z.string().optional(),
    passwordFile: z.string().optional(),
  }),
]);

const targetSchema = z.object({
  url: httpUrl,
  auth: authSchema.optional(),
  insecureTls: z.boolean().optional(),
});

const endpointSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    kind: z.enum(['unbound', 'dnsdist']),
    instances: z.array(z.string().min(1)).optional(),
    scrape: targetSchema.optional(),
    prometheus: z
      .object({
        labels: z
          .record(z.string(), z.string())
          .refine((l) => Object.keys(l).length > 0, 'Name at least one label, e.g. instance')
          .superRefine((l, ctx) => {
            for (const k of Object.keys(l)) {
              if (!LABEL_NAME.test(k)) ctx.addIssue({ code: 'custom', message: `"${k}" is not a valid Prometheus label name` });
            }
          }),
      })
      .optional(),
  })
  .refine((e) => Boolean(e.scrape) !== Boolean(e.prometheus), 'Give exactly one of `scrape` or `prometheus`');

const companionsSchema = z.object({
  prometheus: targetSchema.optional(),
  endpoints: z.array(endpointSchema).optional(),
});

type Auth = z.infer<typeof authSchema>;

function credentials(auth: Auth | undefined, where: string): Pick<HttpTarget, 'headers' | 'secrets'> {
  if (!auth) return { headers: [], secrets: [] };
  if ('header' in auth) {
    const value = secretValue(auth.value, auth.valueFile);
    if (!value) throw new Error(`${where}: auth needs a value or valueFile`);
    // The part after a scheme ("Bearer x"), in case only that is echoed.
    const rest = value.replace(/^\S+\s+/, '');
    return { headers: [[auth.header, value]], secrets: rest === value ? [value] : [value, rest] };
  }
  const password = secretValue(auth.password, auth.passwordFile) ?? '';
  const token = Buffer.from(`${auth.username}:${password}`).toString('base64');
  return { headers: [['Authorization', `Basic ${token}`]], secrets: password ? [token, password] : [token] };
}

function target(t: z.infer<typeof targetSchema>, where: string): HttpTarget {
  return { url: t.url, ...credentials(t.auth, where), insecureTls: t.insecureTls ?? false };
}

// Reads `companions:` from the config file. Throws with the problem, like the
// rest of the configuration.
export function loadCompanions(raw: unknown, env: NodeJS.ProcessEnv): CompanionsConfig {
  const envUrl = (own(env, 'PROMETHEUS_URL') ?? '').trim();
  if (raw === undefined && !envUrl) return NO_COMPANIONS;
  const parsed = companionsSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new Error(`companions: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const c = parsed.data;
  let prometheus = c.prometheus ? target(c.prometheus, 'companions.prometheus') : null;
  if (envUrl) {
    const url = httpUrl.safeParse(envUrl);
    if (!url.success) throw new Error(`PROMETHEUS_URL: ${url.error.issues.map((i) => i.message).join('; ')}`);
    prometheus = { ...(prometheus ?? { headers: [], secrets: [], insecureTls: false }), url: url.data };
  }
  const seen = new Set<string>();
  const endpoints: CompanionEndpoint[] = [];
  for (const e of c.endpoints ?? []) {
    if (seen.has(e.name)) throw new Error(`companions: the endpoint name "${e.name}" is used twice`);
    seen.add(e.name);
    const where = `companions endpoint "${e.name}"`;
    let source: CompanionSource;
    if (e.scrape) {
      source = { type: 'scrape', ...target(e.scrape, where) };
    } else {
      if (!prometheus) throw new Error(`${where} reads from Prometheus, but companions.prometheus.url (or PROMETHEUS_URL) is not set`);
      source = { type: 'prometheus', labels: Object.entries(e.prometheus?.labels ?? {}) };
    }
    endpoints.push({ name: e.name, kind: e.kind, instances: [...new Set(e.instances ?? [])], source });
  }
  return { prometheus, endpoints };
}
