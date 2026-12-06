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
