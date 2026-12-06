import type { QueryFilters } from '../shared/types.js';

// Fields where typed text matches anywhere, like Pi-hole's own query log
// search. Pi-hole matches them exactly unless they contain `*`.
export type TextFilter = 'domain' | 'client';

const anywhere = (value: string | undefined, exact: boolean): string | undefined => {
  const v = value?.trim();
  if (!v) return value;
  return exact || v.includes('*') ? v : `*${v}*`;
};

// Whether two filter sets ask for the same thing, so an unchanged set can
// keep its identity and not reload the log.
export function sameFilters(a: QueryFilters, b: QueryFilters): boolean {
  const same = (x: string | undefined, y: string | undefined) => (x ?? '') === (y ?? '');
  return (
    same(a.domain, b.domain) &&
    same(a.client, b.client) &&
    same(a.status, b.status) &&
    same(a.type, b.type) &&
    same(a.upstream, b.upstream)
  );
}

// The filters to send: typed text without a `*` becomes `*text*`; a value
// picked by clicking a row (listed in `exact`) is sent as it is.
export function requestFilters(draft: QueryFilters, exact: ReadonlySet<TextFilter>): QueryFilters {
  const out: QueryFilters = { ...draft };
  if (draft.domain !== undefined) out.domain = anywhere(draft.domain, exact.has('domain'));
  if (draft.client !== undefined) out.client = anywhere(draft.client, exact.has('client'));
  return out;
}

// ── Time range ──────────────────────────────────────────────────────────────

// 'recent' is what Pi-hole keeps in memory, newest first, as the log has
// always shown: no range sent. Presets count back from when the log loads.
export type RangePreset = 'recent' | '1h' | '24h' | '7d' | '30d';
export type RangeChoice = { preset: RangePreset } | { preset: 'custom'; from: number; until?: number };

export const RANGE_PRESETS: { preset: RangePreset; label: string; seconds: number }[] = [
  { preset: 'recent', label: 'Recent queries', seconds: 0 },
  { preset: '1h', label: 'Last hour', seconds: 3600 },
  { preset: '24h', label: 'Last 24 hours', seconds: 86_400 },
  { preset: '7d', label: 'Last 7 days', seconds: 7 * 86_400 },
  { preset: '30d', label: 'Last 30 days', seconds: 30 * 86_400 },
];

// The absolute range to send, in Unix seconds, for a log loaded at `now`.
// Every page of one log must send the same range, so this is worked out once
// per newest page and kept for its older pages.
export function resolveRange(choice: RangeChoice, now: number): { from?: number; until?: number } {
  if (choice.preset === 'custom') return { from: choice.from, until: choice.until };
  const seconds = RANGE_PRESETS.find((p) => p.preset === choice.preset)?.seconds ?? 0;
  return seconds ? { from: Math.floor(now) - seconds } : {};
}

// A `datetime-local` value (local time) as Unix seconds; undefined when empty
// or not a date.
export function localInputToSeconds(value: string): number | undefined {
  if (!value) return undefined;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

// Unix seconds as a `datetime-local` value in local time.
export function secondsToLocalInput(seconds: number): string {
  const d = new Date(seconds * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ── Allow / deny from a row ─────────────────────────────────────────────────

interface PresentEntry {
  enabled: boolean;
  comment: string | null;
  groups: string[];
}

export const DEFAULT_GROUP = 'Default';

export interface EntryPlan {
  // Instances without the entry: add it.
  add: string[];
  // Instances whose entry is switched off or not in the Default group: switch
  // it on and add Default, keeping its own comment and other groups.
  update: { instance: string; comment: string | null; groups: string[] }[];
  // Instances whose entry is on and in the Default group already.
  present: string[];
  // Instances whose entries could not be read: left alone, since adding is an
  // upsert and would overwrite an entry that is there.
  unreadable: string[];
}

export function planAddEntry(
  entries: Record<string, PresentEntry | null> | undefined,
  targets: string[],
  unreadable: readonly string[] = []
): EntryPlan {
  const plan: EntryPlan = { add: [], update: [], present: [], unreadable: [] };
  for (const name of targets) {
    if (unreadable.includes(name)) {
      plan.unreadable.push(name);
      continue;
    }
    const e = entries ? Object.entries(entries).find(([k]) => k === name)?.[1] : undefined;
    if (!e) plan.add.push(name);
    else if (e.enabled && e.groups.includes(DEFAULT_GROUP)) plan.present.push(name);
    else {
      const groups = e.groups.includes(DEFAULT_GROUP) ? e.groups : [...e.groups, DEFAULT_GROUP];
      plan.update.push({ instance: name, comment: e.comment, groups });
    }
  }
  return plan;
}
