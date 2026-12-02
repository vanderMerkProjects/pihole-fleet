// Pure comparison logic: builds "presence matrices" (which instance has which
// entry, and where they differ) and the flattened settings diff.

import type {
  ClientEntry,
  ConfigRow,
  DnsRecordEntry,
  DomainEntry,
  GroupEntry,
  ListEntry,
  Matrix,
  MatrixRow,
  PiClient,
  PiDomain,
  PiGroup,
  PiList,
} from '../../shared/types.js';

// ── Groups: ids differ per instance, so everything is compared by name ──────

export function groupNames(groups: PiGroup[]): Map<number, string> {
  return new Map(groups.map((g) => [g.id, g.name]));
}

export function idsToNames(ids: number[], names: Map<number, string>): string[] {
  return ids.map((id) => names.get(id) ?? `#${id}`).sort();
}

// Maps group names to ids on one instance; reports names that don't exist.
export function namesToIds(names: string[], groups: PiGroup[]): { ids: number[]; missing: string[] } {
  const byName = new Map(groups.map((g) => [g.name, g.id]));
  const ids: number[] = [];
  const missing: string[] = [];
  for (const n of names) {
    const id = byName.get(n);
    if (id === undefined) missing.push(n);
    else ids.push(id);
  }
  return { ids, missing };
}

export function normalizeDomain(d: PiDomain, names: Map<number, string>): DomainEntry {
  return {
    domain: d.domain,
    type: d.type,
    kind: d.kind,
    comment: d.comment || null,
    groups: idsToNames(d.groups ?? [], names),
    enabled: Boolean(d.enabled),
  };
}

export function normalizeList(l: PiList, names: Map<number, string>): ListEntry {
  return {
    address: l.address,
    type: l.type,
    comment: l.comment || null,
    groups: idsToNames(l.groups ?? [], names),
    enabled: Boolean(l.enabled),
    number: l.number,
    status: l.status,
  };
}

export function normalizeGroup(g: PiGroup): GroupEntry {
  return { name: g.name, comment: g.comment || null, enabled: Boolean(g.enabled) };
}

export function normalizeClient(c: PiClient, names: Map<number, string>): ClientEntry {
  return { client: c.client, comment: c.comment || null, groups: idsToNames(c.groups ?? [], names) };
}

export const domainKey = (d: { domain: string; type: string; kind: string }) => `${d.type}/${d.kind}/${d.domain}`;
export const listKey = (l: { address: string; type: string }) => `${l.type}/${l.address}`;

// ── Generic matrix ───────────────────────────────────────────────────────────

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function buildMatrix<T extends object>(
  instances: string[],
  data: Record<string, T[]>,
  errors: Record<string, string>,
  keyOf: (e: T) => string,
  compareFields: (keyof T)[]
): Matrix<T> {
  const readable = instances.filter((i) => data[i] !== undefined);
  const byKey = new Map<string, Record<string, T | null>>();
  for (const inst of readable) {
    for (const entry of data[inst] ?? []) {
      const k = keyOf(entry);
      let row = byKey.get(k);
      if (!row) {
        row = Object.fromEntries(instances.map((i) => [i, null]));
        byKey.set(k, row);
      }
      row[inst] = entry;
    }
  }

  const rows: MatrixRow<T>[] = [];
  for (const [key, entries] of byKey) {
    const present = readable.map((i) => entries[i]).filter((e): e is T => e != null);
    const differingFields = compareFields
      .filter((f) => present.some((e) => !same(e[f], present[0]?.[f])))
      .map(String);
    const status =
      present.length < readable.length ? 'missing' : differingFields.length ? 'differs' : 'same';
    rows.push({ key, entries, status, differingFields });
  }
  rows.sort((a, b) => a.key.localeCompare(b.key));
  return { instances, errors, rows };
}

// ── Local DNS records (config arrays) ────────────────────────────────────────

// dns.hosts item: "192.168.1.10 nas.lan nas" → key "nas.lan nas", value IP
export function parseHostRecord(raw: string): DnsRecordEntry {
  const parts = raw.trim().split(/\s+/);
  const ip = parts.shift() ?? '';
  return { key: parts.join(' ').toLowerCase(), value: ip, raw };
}

// dns.cnameRecords item: "alias.lan,target.lan[,ttl]" → key alias, value rest
export function parseCnameRecord(raw: string): DnsRecordEntry {
  const [cname = '', ...rest] = raw.split(',').map((s) => s.trim());
  return { key: cname.toLowerCase(), value: rest.join(','), raw };
}

// ── Settings ─────────────────────────────────────────────────────────────────

export interface FlatConfigItem {
  value: unknown;
  type?: string;
  description?: string;
  restartsDns: boolean;
  envLocked: boolean;
}

function isDetailedItem(v: unknown): v is {
  value: unknown;
  type?: string;
  description?: string;
  flags?: { restart_dnsmasq?: boolean; env_var?: boolean };
} {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && 'value' in v && ('flags' in v || 'type' in v);
}

// Flattens GET /api/config?detailed=true into dotted paths.
export function flattenDetailedConfig(tree: Record<string, unknown>, prefix = ''): Map<string, FlatConfigItem> {
  const out = new Map<string, FlatConfigItem>();
  for (const [k, v] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (isDetailedItem(v)) {
      out.set(path, {
        value: v.value,
        type: v.type,
        description: v.description,
        restartsDns: Boolean(v.flags?.restart_dnsmasq),
        envLocked: Boolean(v.flags?.env_var),
      });
    } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      for (const [p, item] of flattenDetailedConfig(v as Record<string, unknown>, path)) out.set(p, item);
    } else {
      out.set(path, { value: v, restartsDns: false, envLocked: false });
    }
  }
  return out;
}

const SECRET_SEGMENT = /(pwhash|secret|password|passwd|token|apikey|api_key|privkey|private_key)/i;

export function isSecretPath(path: string): boolean {
  const last = path.split('.').pop() ?? '';
  return SECRET_SEGMENT.test(last);
}

export const REDACTED = '[redacted]';

// Wildcard match without regular expressions: `*` matches any run of
// characters, `?` one character. Linear-time greedy matcher with
// backtracking to the last star.
export function globMatch(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      mark = t;
    } else if (star !== -1) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

export function isIgnored(path: string, patterns: string[]): boolean {
  return patterns.some((p) => globMatch(p, path));
}

export function buildSettingsRows(
  instances: string[],
  flat: Record<string, Map<string, FlatConfigItem>>,
  ignorePatterns: string[]
): ConfigRow[] {
  const ignore = ignorePatterns;
  const readable = instances.filter((i) => flat[i] !== undefined);
  const paths = new Set<string>();
  for (const i of readable) for (const p of flat[i]?.keys() ?? []) paths.add(p);

  const rows: ConfigRow[] = [];
  for (const path of [...paths].sort()) {
    const secret = isSecretPath(path);
    const items = readable.map((i) => [i, flat[i]?.get(path)] as const);
    const raw = items.map(([, it]) => (it ? JSON.stringify(it.value) : undefined));
    const differs = raw.some((r) => r !== raw[0]);
    const values: Record<string, unknown> = {};
    for (const [i, it] of items) {
      if (!it) values[i] = undefined;
      else if (secret) values[i] = it.value === '' || it.value == null ? '' : REDACTED;
      else values[i] = it.value;
    }
    const first = items.find(([, it]) => it)?.[1];
    rows.push({
      path,
      topic: path.split('.')[0] ?? path,
      values,
      differs,
      secret,
      ignored: isIgnored(path, ignore),
      restartsDns: items.some(([, it]) => it?.restartsDns),
      envLocked: items.filter(([, it]) => it?.envLocked).map(([i]) => i),
      type: first?.type,
      description: first?.description,
    });
  }
  return rows;
}

// "dns.upstreams", value → { dns: { upstreams: value } }
export function nestPath(path: string, value: unknown): Record<string, unknown> {
  const parts = path.split('.');
  const root: Record<string, unknown> = {};
  let node = root;
  parts.forEach((p, idx) => {
    if (idx === parts.length - 1) {
      node[p] = value;
    } else {
      const next: Record<string, unknown> = {};
      node[p] = next;
      node = next;
    }
  });
  return root;
}

export function mergeDeep(target: Record<string, unknown>, src: Record<string, unknown>): Record<string, unknown> {
  for (const [k, v] of Object.entries(src)) {
    const t = target[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && t && typeof t === 'object' && !Array.isArray(t)) {
      mergeDeep(t as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      target[k] = v;
    }
  }
  return target;
}
