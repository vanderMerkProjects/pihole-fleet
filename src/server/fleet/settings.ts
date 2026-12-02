// Reading, planning and applying Pi-hole settings across instances. Used by
// the settings page and by scheduled sync.

import { own } from '../../shared/safe.js';
import type { InstanceResult } from '../../shared/types.js';
import { flattenDetailedConfig, type FlatConfigItem, isSecretPath, mergeDeep, nestPath } from './diff.js';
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
}

export async function readFlatConfig(fleet: Fleet, names?: string[]): Promise<FlatConfigRead> {
  const flat: Record<string, Map<string, FlatConfigItem>> = {};
  const errors: Record<string, string> = {};
  for (const res of await fleet.runAll(async (c) => (await c.getConfigDetailed()).config, names)) {
    if (res.ok) flat[res.instance] = flattenDetailedConfig(res.data);
    else errors[res.instance] = res.error;
  }
  return { flat, errors };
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
      // Already the requested value: nothing to do, even if env-locked.
      if (JSON.stringify(cur.value) === JSON.stringify(value)) continue;
      if (cur.envLocked) {
        problems.push(`${ch.path} on ${t} is set by an environment variable (FTLCONF_…) and can't be changed via the API.`);
        continue;
      }
      planned.get(t)?.push({ path: ch.path, from: cur.value, to: value, restartsDns: cur.restartsDns });
    }
  }
  return { perInstance: Object.fromEntries(planned), errors, problems };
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
