// Pure comparison logic: builds "presence matrices" (which instance has which
// entry, and where they differ) and the flattened settings diff.

import { field, own, setOwn } from '../../shared/safe.js';
import type {
  ClientEntry,
  ConfigOption,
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

// Pi-hole may omit empty arrays; treat anything that isn't an array as empty.
function listOf(v: unknown): number[] {
  return Array.isArray(v) ? (v as number[]) : [];
}

export function normalizeDomain(d: PiDomain, names: Map<number, string>): DomainEntry {
  return {
    domain: d.domain,
    type: d.type,
    kind: d.kind,
    comment: d.comment || null,
    groups: idsToNames(listOf(d.groups), names),
    enabled: Boolean(d.enabled),
    modified: d.date_modified,
  };
}

export function normalizeList(l: PiList, names: Map<number, string>): ListEntry {
  return {
    address: l.address,
    type: l.type,
    comment: l.comment || null,
    groups: idsToNames(listOf(l.groups), names),
    enabled: Boolean(l.enabled),
    number: l.number,
    status: l.status,
    modified: l.date_modified,
  };
}

export function normalizeGroup(g: PiGroup): GroupEntry {
  return { name: g.name, comment: g.comment || null, enabled: Boolean(g.enabled), modified: g.date_modified };
}

export function normalizeClient(c: PiClient, names: Map<number, string>): ClientEntry {
  return { client: c.client, comment: c.comment || null, groups: idsToNames(listOf(c.groups), names), modified: c.date_modified };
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
  compareFields: (keyof T)[],
  // Instances compared with each other (one group per site). An entry that
  // no instance of a group has is not missing there.
  groups: string[][] = [instances]
): Matrix<T> {
  const byInstance = new Map(Object.entries(data));
  const readable = instances.filter((i) => byInstance.has(i));
  const readableGroups = groups.map((g) => g.filter((i) => byInstance.has(i)));
  const byKey = new Map<string, Map<string, T>>();
  for (const inst of readable) {
    for (const entry of byInstance.get(inst) ?? []) {
      const k = keyOf(entry);
      let row = byKey.get(k);
      if (!row) {
        row = new Map();
        byKey.set(k, row);
      }
      row.set(inst, entry);
    }
  }

  const rows: MatrixRow<T>[] = [];
  for (const [key, row] of byKey) {
    let missing = false;
    const differing = new Set<keyof T>();
    for (const group of readableGroups) {
      const present = group.map((i) => row.get(i)).filter((e): e is T => e !== undefined);
      const first = present.at(0);
      if (first === undefined) continue;
      if (present.length < group.length) missing = true;
      for (const f of compareFields) {
        if (present.some((e) => !same(field(e, f), field(first, f)))) differing.add(f);
      }
    }
    const differingFields = compareFields.filter((f) => differing.has(f)).map(String);
    const status = missing ? 'missing' : differingFields.length ? 'differs' : 'same';
    const entries = Object.fromEntries(instances.map((i): [string, T | null] => [i, row.get(i) ?? null]));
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
  // Pi-hole's default value, the values an enum allows, and its description
  // of the values other settings allow.
  default?: unknown;
  options?: ConfigOption[];
  allowed?: string;
  restartsDns: boolean;
  envLocked: boolean;
}

function isDetailedItem(v: unknown): v is {
  value: unknown;
  type?: string;
  description?: string;
  default?: unknown;
  allowed?: unknown;
  flags?: { restart_dnsmasq?: boolean; env_var?: boolean };
} {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && 'value' in v && ('flags' in v || 'type' in v);
}

// Enums list their values as [{ item, description }]; other settings describe
// what they allow in a sentence (or give null).
function readAllowed(allowed: unknown): Pick<FlatConfigItem, 'options' | 'allowed'> {
  if (typeof allowed === 'string') return allowed ? { allowed } : {};
  if (!Array.isArray(allowed)) return {};
  const options: ConfigOption[] = [];
  for (const a of allowed as unknown[]) {
    const item = typeof a === 'object' && a !== null ? (a as { item?: unknown; description?: unknown }) : undefined;
    if (typeof item?.item !== 'string' && typeof item?.item !== 'number') continue;
    options.push({ value: item.item, ...(typeof item.description === 'string' ? { description: item.description } : {}) });
  }
  return options.length ? { options } : {};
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
        ...('default' in v ? { default: v.default } : {}),
        ...readAllowed(v.allowed),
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

// A secret by its name, or a write-only password by its type.
export function isSecretItem(path: string, item?: Pick<FlatConfigItem, 'type'>): boolean {
  return isSecretPath(path) || Boolean(item?.type?.startsWith('password'));
}

export const REDACTED = '[redacted]';

// Secrets are only compared as set or not set: Pi-hole salts its password
// hashes, so two instances with the same password still store different
// values. A path an instance doesn't have counts as not set.
function secretIsSet(item: FlatConfigItem | undefined): boolean {
  return item !== undefined && item.value !== '' && item.value != null;
}

// Wildcard match without regular expressions: `*` matches any run of
// characters, `?` one character. Linear-time greedy matcher with
// backtracking to the last star.
export function globMatch(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    const pc = pattern.charAt(p);
    if (p < pattern.length && (pc === '?' || pc === text.charAt(t))) {
      p++;
      t++;
    } else if (pc === '*') {
      star = p++;
      mark = t;
    } else if (star !== -1) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (pattern.charAt(p) === '*') p++;
  return p === pattern.length;
}

export function isIgnored(path: string, patterns: string[]): boolean {
  return patterns.some((p) => globMatch(p, path));
}

export function buildSettingsRows(
  instances: string[],
  flat: Record<string, Map<string, FlatConfigItem>>,
  ignorePatterns: string[],
  // As for buildMatrix.
  groups: string[][] = [instances]
): ConfigRow[] {
  const byInstance = new Map(Object.entries(flat));
  const readable = instances.filter((i) => byInstance.has(i));
  const paths = new Set<string>();
  for (const items of byInstance.values()) for (const p of items.keys()) paths.add(p);

  const rows: ConfigRow[] = [];
  for (const path of [...paths].sort()) {
    const items = readable.map((i) => [i, byInstance.get(i)?.get(path)] as const);
    const secret = isSecretPath(path) || items.some(([, it]) => isSecretItem(path, it));
    const byName = new Map(items);
    const comparable = (i: string) => {
      const it = byName.get(i);
      return secret ? secretIsSet(it) : it ? JSON.stringify(it.value) : undefined;
    };
    const differs = groups.some((g) => new Set(g.filter((i) => byName.has(i)).map(comparable)).size > 1);
    const values = Object.fromEntries(
      items.map(([i, it]): [string, unknown] => {
        if (!it) return [i, undefined];
        if (secret) return [i, secretIsSet(it) ? REDACTED : ''];
        return [i, it.value];
      })
    );
    const first = items.find(([, it]) => it)?.[1];
    rows.push({
      path,
      topic: path.split('.').at(0) ?? path,
      values,
      differs,
      secret,
      ignored: isIgnored(path, ignorePatterns),
      restartsDns: items.some(([, it]) => it?.restartsDns),
      envLocked: items.filter(([, it]) => it?.envLocked).map(([i]) => i),
      type: first?.type,
      description: first?.description,
      // A secret's default is left out with its value.
      ...(!secret && first && 'default' in first ? { default: first.default } : {}),
      ...(first?.options ? { options: first.options } : {}),
      ...(first?.allowed ? { allowed: first.allowed } : {}),
    });
  }
  return rows;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function assertSafeKey(k: string): void {
  if (FORBIDDEN_KEYS.has(k)) throw new Error(`Invalid key: ${k}`);
}

// "dns.upstreams", value → { dns: { upstreams: value } }
export function nestPath(path: string, value: unknown): Record<string, unknown> {
  const parts = path.split('.');
  parts.forEach(assertSafeKey);
  return parts.reduceRight<unknown>((inner, key) => Object.fromEntries([[key, inner]]), value) as Record<string, unknown>;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function mergeDeep(target: Record<string, unknown>, src: Record<string, unknown>): Record<string, unknown> {
  for (const [k, v] of Object.entries(src)) {
    assertSafeKey(k);
    const t = own(target, k);
    if (isPlainObject(v) && isPlainObject(t)) mergeDeep(t, v);
    else setOwn(target, k, v);
  }
  return target;
}
