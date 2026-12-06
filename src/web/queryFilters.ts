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
}

// Which target instances need the entry added, which have it switched off
// (enable it, keeping their own comment and groups), and which already have
// it on. An instance whose entries could not be read is treated as missing it:
// adding is an upsert, so that is safe, only less careful with its comment.
export function planAddEntry(
  entries: Record<string, PresentEntry | null> | undefined,
  targets: string[]
): { add: string[]; enable: string[]; present: string[] } {
  const add: string[] = [];
  const enable: string[] = [];
  const present: string[] = [];
  for (const name of targets) {
    const e = entries ? Object.entries(entries).find(([k]) => k === name)?.[1] : undefined;
    if (!e) add.push(name);
    else if (e.enabled) present.push(name);
    else enable.push(name);
  }
  return { add, enable, present };
}
