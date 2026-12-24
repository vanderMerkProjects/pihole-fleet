// Sites: every Pi-hole instance belongs to one site (a location or owner).
// Drift is compared within a site, and a change never reaches another site
// unless the request says so. Sites come from the config file (`sites:` and
// `instances[].site`) and from the app; the config file wins.
//
// With a single site everything works as if sites didn't exist. An instance
// without a site while there are several is "unassigned" (null): it is never
// a default target and is compared with nothing.

import { z } from 'zod';
import { own } from '../shared/safe.js';

export const SITE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const siteIdSchema = z.string().regex(SITE_ID, 'Use lowercase letters, digits and dashes');
export const siteNameSchema = z.string().trim().min(1).max(64);

const FALLBACK: { id: string; name: string } = { id: 'home', name: 'Home' };

// In the config file.
export const fileSitesSchema = z
  .object({
    list: z.array(z.object({ id: siteIdSchema, name: siteNameSchema.optional() })).min(1).max(100),
    default: siteIdSchema.optional(),
    original: siteIdSchema.optional(),
    compareAcross: z.boolean().optional(),
  })
  .optional();

// As stored by the app.
export const storedSitesSchema = z.object({
  list: z.array(z.object({ id: siteIdSchema, name: siteNameSchema })),
  default: siteIdSchema.optional(),
  compareAcross: z.boolean().optional(),
  // The site that was alone until a second one was added. Jobs, backup
  // selections and API tokens saved without naming a site stay with it, also
  // when the default site changes.
  original: siteIdSchema.optional(),
  // Instance name → site id.
  assigned: z.record(z.string(), siteIdSchema),
});
export type StoredSites = z.infer<typeof storedSitesSchema>;

export interface SiteConfig {
  id: string;
  name: string;
  source: 'env' | 'app';
}

export interface SitesBase {
  list: SiteConfig[];
  default?: string;
  original?: string;
  compareAcross?: boolean;
  // From `instances[].site`.
  assigned: Map<string, string>;
}

export function loadFileSites(raw: unknown, assigned: Map<string, string>): SitesBase {
  const parsed = fileSitesSchema.parse(raw);
  const list = (parsed?.list ?? []).map((s): SiteConfig => ({ id: s.id, name: s.name ?? s.id, source: 'env' }));
  const problem = duplicate(list);
  if (problem) throw new Error(`${problem} in the config file's sites`);
  return { list, default: parsed?.default, original: parsed?.original, compareAcross: parsed?.compareAcross, assigned };
}

// The first id or name (ignoring case) that two sites share.
export function duplicate(list: { id: string; name: string }[]): string | null {
  const seen = new Map<string, string>();
  for (const s of list) {
    for (const key of new Set([s.id, s.name.toLowerCase()])) {
      const other = seen.get(key);
      if (other !== undefined && other !== s.id) return `Site "${s.name}" has the same id or name as another site`;
      if (other !== undefined && key === s.id) return `Site id "${s.id}" is used twice`;
      seen.set(key, s.id);
    }
  }
  return null;
}

// An id for a new site, from its name.
export function newSiteId(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40)
      .replace(/-$/, '') || 'site';
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${String(n)}`;
  return id;
}

export class Sites {
  private constructor(
    readonly list: readonly SiteConfig[],
    readonly defaultId: string,
    readonly originalId: string,
    readonly compareAcross: boolean,
    private readonly byInstance: ReadonlyMap<string, string | null>
  ) {}

  static resolve(base: SitesBase, stored: StoredSites | undefined, instances: string[]): { sites: Sites; warnings: string[] } {
    const warnings: string[] = [];
    const list: SiteConfig[] = [...base.list];
    for (const s of stored?.list ?? []) {
      const next: SiteConfig = { ...s, source: 'app' };
      if (duplicate([...list, next])) warnings.push(`Site "${s.name}" is also set in the config file, which wins.`);
      else list.push(next);
    }
    if (list.length === 0) list.push({ ...FALLBACK, source: 'app' });
    const known = new Set(list.map((s) => s.id));
    const only = list.length === 1 ? list[0] : undefined;

    const wanted = base.default ?? stored?.default;
    if (wanted !== undefined && !known.has(wanted)) warnings.push(`The default site "${wanted}" does not exist.`);
    const defaultId = wanted !== undefined && known.has(wanted) ? wanted : (list[0]?.id ?? FALLBACK.id);

    // Kept even when that site is gone: nothing then belongs to it, instead
    // of old jobs and tokens silently moving to another site.
    const originalId = base.original ?? stored?.original ?? defaultId;
    if (!known.has(originalId)) {
      // What the config file sets can't be repaired in the app.
      const fixed = base.original !== undefined || base.default !== undefined;
      const repair = fixed ? "Set `original` in the config file's sites to an existing one." : 'Choose a default site to use that one instead.';
      warnings.push(
        `The site "${originalId}" no longer exists. Sync jobs, backup selections and API tokens that name no site belonged to it and now have no instances. ${repair}`
      );
    }

    const byInstance = new Map<string, string | null>();
    for (const name of instances) {
      const id = base.assigned.get(name) ?? own(stored?.assigned ?? {}, name);
      if (id !== undefined && known.has(id)) {
        byInstance.set(name, id);
        continue;
      }
      if (id !== undefined) warnings.push(`Instance "${name}" names a site that does not exist: ${id}.`);
      // A site that is named but missing never falls back to another one.
      const fallback = id === undefined && only ? only.id : null;
      if (id === undefined && fallback === null) warnings.push(`Instance "${name}" has no site. Choose one on the Pi-hole instances page or with \`site\` in the config file.`);
      byInstance.set(name, fallback);
    }
    return {
      sites: new Sites(list, defaultId, originalId, base.compareAcross ?? stored?.compareAcross ?? false, byInstance),
      warnings,
    };
  }

  // Whether requests must say where a change goes: also for an instance in no
  // site, even when it is the only one.
  get several(): boolean {
    return this.list.length > 1 || [...this.byInstance.values()].includes(null);
  }

  // The site of an instance; null while it has none.
  of(instance: string): string | null {
    return this.byInstance.get(instance) ?? null;
  }

  // By id, or by name ignoring case.
  find(ref: string): SiteConfig | undefined {
    const key = ref.trim().toLowerCase();
    return this.list.find((s) => s.id === key) ?? this.list.find((s) => s.name.toLowerCase() === key);
  }

  // Whether what names no site must be held to the original one: there are
  // several, the only one left is another, or an instance is in none.
  get limited(): boolean {
    return this.several || !this.list.some((s) => s.id === this.originalId);
  }

  // What an empty selection stands for: every instance while there is only
  // the original site, otherwise those of that site or of `like`'s site.
  implied(like?: string | null): string[] {
    if (!this.limited) return [...this.byInstance.keys()];
    if (!like) return this.members(this.originalId);
    const id = this.of(like);
    return id === null ? [like] : this.members(id);
  }

  members(id: string): string[] {
    return [...this.byInstance].filter(([, site]) => site === id).map(([name]) => name);
  }

  // Instances to compare with each other: one group per site, and one for
  // each unassigned instance.
  groups(instances: string[] = [...this.byInstance.keys()]): string[][] {
    const groups = new Map<string, string[]>();
    for (const name of instances) {
      const key = this.keyOf(name);
      groups.set(key, [...(groups.get(key) ?? []), name]);
    }
    return [...groups.values()];
  }

  // As groups(), but the sites together when they are compared with each
  // other. An unassigned instance is compared with nothing either way.
  compareGroups(instances: string[]): string[][] {
    if (!this.compareAcross) return this.groups(instances);
    const assigned = instances.filter((n) => this.of(n) !== null);
    return [...(assigned.length ? [assigned] : []), ...instances.filter((n) => this.of(n) === null).map((n) => [n])];
  }

  // Whether these instances belong to more than one site (an unassigned
  // instance counts as a site of its own).
  spans(instances: string[]): boolean {
    return new Set(instances.map((n) => this.keyOf(n))).size > 1;
  }

  // For messages: "Site A (pihole-a, pihole-b); Site B (pihole-c)".
  describe(instances: string[]): string {
    return this.groups(instances)
      .map((g) => `${this.label(g[0] ?? '')} (${g.join(', ')})`)
      .join('; ');
  }

  private label(instance: string): string {
    const id = this.of(instance);
    return this.list.find((s) => s.id === id)?.name ?? 'no site';
  }

  private keyOf(instance: string): string {
    const id = this.of(instance);
    return id === null ? `instance:${instance}` : `site:${id}`;
  }
}
