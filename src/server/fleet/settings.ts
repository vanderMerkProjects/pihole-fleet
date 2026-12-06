// Reading, planning and applying Pi-hole settings across instances. Used by
// the settings page and by scheduled sync.

import { readDnsServers } from '../../shared/pihole-forms.js';
import { own } from '../../shared/safe.js';
import type { DnsServerSuggestion, InstanceResult } from '../../shared/types.js';
import { flattenDetailedConfig, type FlatConfigItem, isSecretItem, isSecretPath, mergeDeep, nestPath } from './diff.js';
import type { Fleet } from './fleet.js';

export interface SettingChange {
  path: string;
  // Either an explicit value, or copy the value from another instance.
  value?: unknown;
  fromInstance?: string;
}

export interface PlannedChange {
  path: string;
  from: unknown;
  to: unknown;
  restartsDns: boolean;
}

export interface SettingsPlan {
  // instance → changes that actually change something
  perInstance: Record<string, PlannedChange[]>;
  errors: Record<string, string>;
  problems: string[];
}

export interface FlatConfigRead {
  flat: Record<string, Map<string, FlatConfigItem>>;
  errors: Record<string, string>;
  // Pi-hole's suggested upstream providers, from the first instance read.
  dnsServers?: DnsServerSuggestion[];
}

const kindOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'list' : typeof v);
const KIND_NAMES = new Map([
  ['boolean', 'true or false'],
  ['number', 'a number'],
  ['string', 'text'],
  ['list', 'a list of text'],
]);
const kindName = (k: string) => KIND_NAMES.get(k) ?? k;

// Checks a value typed in by a user against the setting it replaces: the same
// kind of value (yes/no, number, text, list of text), whole numbers for
// integer settings, and one of the listed values for an enum. Pi-hole checks
// the rest (addresses, ranges) when the change is written.
export function valueProblem(item: FlatConfigItem, value: unknown): string | null {
  if (item.options?.length) {
    return item.options.some((o) => o.value === value)
      ? null
      : `must be one of ${item.options.map((o) => JSON.stringify(o.value)).join(', ')}`;
  }
  // A setting that may be empty (null) is compared by the kind of value it
  // holds otherwise, its current value or its default; null stays allowed.
  const nullable = item.value === null || item.default === null;
  if (value === null) return nullable ? null : `must be ${kindName(kindOf(item.value))}, not null`;
  const ref = item.value ?? item.default;
  if (ref === null || ref === undefined) return null;
  const want = kindOf(ref);
  const got = kindOf(value);
  if (want !== got) return `must be ${kindName(want)}, not ${kindName(got)}`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'must be a finite number';
    const type = item.type ?? '';
    if (type.includes('integer') && !Number.isInteger(value)) return 'must be a whole number';
    if (type.startsWith('unsigned') && value < 0) return 'must not be negative';
    if (type.includes('16 bit') && value > 65535) return 'must be at most 65535';
  }
  if (Array.isArray(value) && Array.isArray(ref) && ref.every((x) => typeof x === 'string')) {
    if (!value.every((x) => typeof x === 'string')) return 'must be a list of text';
  }
  return null;
}

export async function readFlatConfig(fleet: Fleet, names?: string[]): Promise<FlatConfigRead> {
  const flat: Record<string, Map<string, FlatConfigItem>> = {};
  const errors: Record<string, string> = {};
  let dnsServers: DnsServerSuggestion[] = [];
  for (const res of await fleet.runAll(async (c) => c.getConfigDetailed(), names)) {
    if (res.ok) {
      flat[res.instance] = flattenDetailedConfig(res.data.config);
      if (!dnsServers.length) dnsServers = readDnsServers(res.data.dns_servers);
    } else errors[res.instance] = res.error;
  }
  return { flat, errors, dnsServers };
}

// `read` may pass configurations already read (it must cover the targets and
// the source instances of the changes); otherwise they are read here.
export async function planSettings(
  fleet: Fleet,
  changes: SettingChange[],
  targets: string[],
  read?: FlatConfigRead
): Promise<SettingsPlan> {
  const sources = changes.map((c) => c.fromInstance).filter((s): s is string => Boolean(s));
  const { flat, errors } = read ?? (await readFlatConfig(fleet, [...new Set([...targets, ...sources])]));
  const problems: string[] = [];
  const flatOf = new Map(Object.entries(flat));
  const errorOf = new Map(Object.entries(errors));
  const planned = new Map<string, PlannedChange[]>(targets.map((t) => [t, []]));

  for (const ch of changes) {
    if (isSecretPath(ch.path)) {
      problems.push(`${ch.path} holds a secret and can't be copied or set from here.`);
      continue;
    }
    let value = ch.value;
    if (ch.fromInstance) {
      const src = flatOf.get(ch.fromInstance)?.get(ch.path);
      if (!src) {
        const why = errorOf.get(ch.fromInstance);
        problems.push(`${ch.path} not found on ${ch.fromInstance}${why ? ` (${why})` : ''}.`);
        continue;
      }
      if (isSecretItem(ch.path, src)) {
        problems.push(`${ch.path} holds a secret and can't be copied or set from here.`);
        continue;
      }
      value = src.value;
    }
    for (const t of targets) {
      if (t === ch.fromInstance) continue;
      const items = flatOf.get(t);
      if (!items) continue; // unreadable — reported in errors
      const cur = items.get(ch.path);
      if (!cur) {
        problems.push(`${ch.path} does not exist on ${t} (different Pi-hole version?).`);
        continue;
      }
      if (isSecretItem(ch.path, cur)) {
        problems.push(`${ch.path} holds a secret and can't be copied or set from here.`);
        continue;
      }
      // A value typed in (not copied from another instance) must fit the
      // setting; copies keep the source's value as it is.
      const bad = ch.fromInstance ? null : valueProblem(cur, value);
      if (bad) {
        problems.push(`${ch.path} on ${t} ${bad}.`);
        continue;
      }
      // Already the requested value: nothing to do, even if env-locked.
      if (JSON.stringify(cur.value) === JSON.stringify(value)) continue;
      if (cur.envLocked) {
        problems.push(`${ch.path} on ${t} is set by an environment variable (FTLCONF_…) and can't be changed via the API.`);
        continue;
      }
      planned.get(t)?.push({ path: ch.path, from: cur.value, to: value, restartsDns: cur.restartsDns });
    }
  }
  return { perInstance: Object.fromEntries(planned), errors, problems: [...new Set(problems)] };
}

// Writes a plan one instance at a time with a health check in between. Call
// only while holding the fleet's rolling lock (inside fleet.exclusive).
export async function applySettingsPlanLocked(
  fleet: Fleet,
  plan: SettingsPlan,
  targets: string[]
): Promise<InstanceResult<{ changed: string[] }>[]> {
  const plannedFor = (name: string) => own(plan.perInstance, name) ?? [];
  const toChange = targets.filter((t) => plannedFor(t).length > 0);
  const results = await fleet.runSequentialLocked(
    async (c) => {
      const changes = plannedFor(c.name);
      const patch = changes.reduce<Record<string, unknown>>((acc, ch) => mergeDeep(acc, nestPath(ch.path, ch.to)), {});
      await c.patchConfig(patch);
      return { changed: changes.map((ch) => ch.path) };
    },
    toChange,
    { healthCheck: true }
  );
  for (const t of targets) {
    const readError = own(plan.errors, t);
    if (readError) results.push({ instance: t, ok: false, error: readError });
    else if (!toChange.includes(t)) results.push({ instance: t, ok: true, data: { changed: [] } });
  }
  return results;
}
