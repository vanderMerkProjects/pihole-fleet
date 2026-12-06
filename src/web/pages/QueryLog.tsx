import { useCallback, useEffect, useRef, useState } from 'react';
import type { QueryFilters, QueryLogPage, QueryLogRequest, QueryRow, QuerySuggestions } from '../../shared/types.js';
import { getJson, postJson } from '../api';
import { ErrorBox, InstanceErrors } from '../components';
import { useInstances } from '../instances';
import { latestOnly } from '../latest';
import { requestFilters, sameFilters, type TextFilter } from '../queryFilters';

const LIVE_MS = 2000;
const LENGTHS = [50, 100, 250, 500];
const EMPTY: QueryFilters = {};

const STATUS_LABELS = new Map([
  ['GRAVITY', 'Blocked (gravity)'],
  ['REGEX', 'Blocked (regex)'],
  ['DENYLIST', 'Blocked (deny list)'],
  ['GRAVITY_CNAME', 'Blocked (gravity, CNAME)'],
  ['REGEX_CNAME', 'Blocked (regex, CNAME)'],
  ['DENYLIST_CNAME', 'Blocked (deny list, CNAME)'],
  ['EXTERNAL_BLOCKED_IP', 'Blocked upstream'],
  ['EXTERNAL_BLOCKED_NULL', 'Blocked upstream'],
  ['EXTERNAL_BLOCKED_NXRA', 'Blocked upstream'],
  ['EXTERNAL_BLOCKED_EDE15', 'Blocked upstream'],
  ['SPECIAL_DOMAIN', 'Blocked (special domain)'],
  ['DBBUSY', 'Blocked (database busy)'],
  ['FORWARDED', 'Forwarded'],
  ['CACHE', 'Cached'],
  ['CACHE_STALE', 'Cached (stale)'],
  ['RETRIED', 'Retried'],
  ['RETRIED_DNSSEC', 'Retried (DNSSEC)'],
  ['IN_PROGRESS', 'In progress'],
  ['UNKNOWN', 'Unknown'],
]);
const statusLabel = (s: string | null) => (s ? (STATUS_LABELS.get(s) ?? s) : '—');

const keyOf = (r: QueryRow) => `${r.instance}\u0000${String(r.id)}`;

function timeLabel(t: number): string {
  const d = new Date(t * 1000);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString() : d.toLocaleString();
}

export function QueryLog() {
  const instances = useInstances();
  // '' = every instance, combined into one log.
  const [view, setView] = useState('');
  const [draft, setDraft] = useState<QueryFilters>(EMPTY);
  // What is sent: typed domain/client text matches anywhere in the value.
  const [filters, setFilters] = useState<QueryFilters>(EMPTY);
  // Domain/client values picked by clicking a row, matched exactly.
  const exact = useRef<Set<TextFilter>>(new Set());
  // An unchanged set keeps its identity, so it doesn't reload the log again.
  const applyFilters = useCallback((next: QueryFilters) => {
    setFilters((prev) => (sameFilters(prev, next) ? prev : next));
  }, []);
  const [length, setLength] = useState(100);
  const [live, setLive] = useState(false);
  const [page, setPage] = useState<QueryLogPage | null>(null);
  // Rows that came in with the latest live refresh, shown highlighted.
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  // The last "Load older" was held back because a Pi-hole didn't answer.
  const [held, setHeld] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [suggestions, setSuggestions] = useState<QuerySuggestions | null>(null);
  const [start] = useState(latestOnly);
  const shown = useRef<Set<string>>(new Set());

  // Typing settles for a moment before the log reloads.
  useEffect(() => {
    const t = setTimeout(() => { applyFilters(requestFilters(draft, exact.current)); }, 400);
    return () => { clearTimeout(t); };
  }, [draft, applyFilters]);

  useEffect(() => {
    getJson<QuerySuggestions>('/api/queries/suggestions').then(setSuggestions, () => undefined);
  }, []);

  const request = useCallback(
    (more?: QueryLogPage): QueryLogRequest => ({
      instances: view ? [view] : undefined,
      limit: length,
      filters,
      page: more?.next ?? undefined,
    }),
    [view, length, filters]
  );

  // Every load (refresh, live tick, older page, new filters) goes through
  // here: only the newest request's answer is used.
  const fetchPage = useCallback(
    async (body: QueryLogRequest, apply: (p: QueryLogPage) => void) => {
      const latest = start();
      setLoading(true);
      try {
        const p = await postJson<QueryLogPage>('/api/queries', body);
        if (!latest()) return;
        apply(p);
        setError(null);
      } catch (e) {
        if (latest()) setError(e);
      } finally {
        if (latest()) setLoading(false);
      }
    },
    [start]
  );

  // Newest queries. In live mode this replaces the list on every refresh:
  // Pi-hole updates a query once its answer arrives, so earlier rows change too.
  const loadNewest = useCallback(
    (markFresh: boolean) =>
      fetchPage(request(), (p) => {
        const keys = p.rows.map(keyOf);
        setFresh(markFresh ? new Set(keys.filter((k) => !shown.current.has(k))) : new Set());
        shown.current = new Set(keys);
        setHeld(false);
        setPage(p);
      }),
    [fetchPage, request]
  );

  const loadOlder = () => {
    const current = page;
    if (!current?.next) return;
    void fetchPage(request(current), (p) => {
      const rows = p.rows.filter((r) => !shown.current.has(keyOf(r)));
      for (const r of rows) shown.current.add(keyOf(r));
      setFresh(new Set());
      setHeld(p.rows.length === 0 && Object.keys(p.errors).length > 0);
      setPage({ rows: [...current.rows, ...rows], next: p.next, errors: p.errors });
    });
  };

  // A new view or filter starts over from the newest queries. The old rows go
  // at once, so "Load older" can never continue them under the new filter.
  useEffect(() => {
    shown.current = new Set();
    setPage(null);
    setFresh(new Set());
    void loadNewest(false);
  }, [loadNewest]);

  // Live mode: refresh every few seconds, one request at a time, and not
  // while the tab is hidden.
  const loadRef = useRef(loadNewest);
  useEffect(() => {
    loadRef.current = loadNewest;
  }, [loadNewest]);
  useEffect(() => {
    if (!live) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (!document.hidden) await loadRef.current(true);
      if (!stopped) timer = setTimeout(() => void tick(), LIVE_MS);
    };
    timer = setTimeout(() => void tick(), LIVE_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [live]);

  const set = (key: TextFilter, value: string) => {
    exact.current.delete(key);
    setDraft((d) => ({ ...d, [key]: value }));
  };
  // Clicking a domain or client filters on exactly that value at once.
  const filterOn = (key: keyof QueryFilters, value: string) => {
    if (key === 'domain' || key === 'client') exact.current.add(key);
    const next = { ...draft, [key]: value };
    setDraft(next);
    applyFilters(requestFilters(next, exact.current));
  };
  const clearFilters = () => {
    exact.current.clear();
    setDraft(EMPTY);
    applyFilters(EMPTY);
  };
  const filtered = Object.values(draft).some((v) => typeof v === 'string' && v.trim() !== '');

  const combined = !view && instances.length > 1;
  const rows = page?.rows ?? [];
  const upstreams = (suggestions?.upstream ?? []).filter((u) => !['blocklist', 'permitted', 'cache'].includes(u));

  return (
    <>
      <header className="page-head">
        <h1>Query log</h1>
        <div className="row gap">
          {instances.length > 1 && (
            <select value={view} onChange={(e) => { setView(e.target.value); }} aria-label="Pi-hole">
              <option value="">All Pi-holes (combined)</option>
              {instances.map((i) => (
                <option key={i.name} value={i.name}>
                  {i.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className={live ? 'primary' : undefined}
            aria-pressed={live}
            onClick={() => { setLive((l) => !l); }}
          >
            {live ? '● Live' : 'Live'}
          </button>
          <button type="button" onClick={() => void loadNewest(false)} disabled={loading || live}>
            Refresh
          </button>
        </div>
      </header>

      <div className="toolbar query-filters">
        <input
          type="search"
          placeholder="Domain or part of one"
          value={draft.domain ?? ''}
          onChange={(e) => { set('domain', e.target.value); }}
          aria-label="Domain"
        />
        <input
          type="search"
          placeholder="Client IP or name"
          value={draft.client ?? ''}
          onChange={(e) => { set('client', e.target.value); }}
          aria-label="Client"
        />
        <select value={draft.upstream ?? ''} onChange={(e) => { filterOn('upstream', e.target.value); }} aria-label="Result">
          <option value="">Blocked and allowed</option>
          <option value="blocklist">Blocked</option>
          <option value="permitted">Allowed</option>
          <option value="cache">Answered from cache</option>
          {upstreams.length > 0 && (
            <optgroup label="Forwarded to">
              {upstreams.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <select value={draft.status ?? ''} onChange={(e) => { filterOn('status', e.target.value); }} aria-label="Status">
          <option value="">Any status</option>
          {(suggestions?.status ?? []).map((s) => (
            <option key={s} value={s}>
              {statusLabel(s)}
              {STATUS_LABELS.get(s) && STATUS_LABELS.get(s) !== s ? ` · ${s}` : ''}
            </option>
          ))}
        </select>
        <select value={draft.type ?? ''} onChange={(e) => { filterOn('type', e.target.value); }} aria-label="Query type">
          <option value="">Any type</option>
          {(suggestions?.type ?? []).map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <select value={length} onChange={(e) => { setLength(Number(e.target.value)); }} aria-label="Rows">
          {LENGTHS.map((n) => (
            <option key={n} value={n}>
              {n} rows
            </option>
          ))}
        </select>
        {filtered && (
          <button type="button" className="link" onClick={clearFilters}>
            Clear filters
          </button>
        )}
      </div>

      <ErrorBox error={error} />
      {page && <InstanceErrors errors={page.errors} />}
      {live && <p className="muted small">Showing the newest {length} queries, refreshed every {LIVE_MS / 1000} seconds.</p>}

      <div className="table-wrap">
        <table className="compact query-log">
          <thead>
            <tr>
              <th>Time</th>
              {combined && <th>Pi-hole</th>}
              <th>Type</th>
              <th>Domain</th>
              <th>Client</th>
              <th>Status</th>
              <th>Reply</th>
              <th>Upstream</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={keyOf(r)} className={`${r.blocked ? 'blocked' : ''} ${fresh.has(keyOf(r)) ? 'fresh' : ''}`}>
                <td className="nowrap" title={new Date(r.time * 1000).toLocaleString()}>
                  {timeLabel(r.time)}
                </td>
                {combined && <td className="nowrap">{r.instance}</td>}
                <td className="mono">{r.type}</td>
                <td className="wrap-any">
                  <button type="button" className="link" onClick={() => { filterOn('domain', r.domain); }} title="Show only this domain">
                    {r.domain}
                  </button>
                  {r.cname && <div className="muted small">blocked CNAME {r.cname}</div>}
                </td>
                <td className="wrap-any">
                  <button type="button" className="link" onClick={() => { filterOn('client', r.clientIp); }} title="Show only this client">
                    {r.clientName ?? r.clientIp}
                  </button>
                  {r.clientName && <div className="muted small">{r.clientIp}</div>}
                </td>
                <td className="nowrap">
                  <span className={`badge ${r.blocked ? 'missing' : 'same'}`} title={r.status ?? undefined}>
                    {statusLabel(r.status)}
                  </span>
                </td>
                <td className="nowrap">
                  {r.reply ?? '—'}
                  {r.replyMs !== null && <span className="muted small"> {r.replyMs < 10 ? r.replyMs.toFixed(1) : Math.round(r.replyMs)} ms</span>}
                </td>
                <td className="wrap-any muted">{r.upstream ?? ''}</td>
              </tr>
            ))}
            {page && rows.length === 0 && (
              <tr>
                <td colSpan={combined ? 8 : 7} className="muted center">
                  {filtered ? 'No queries match these filters.' : 'No queries yet.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {!live && page?.next && (
        <div className="row top-gap">
          <button type="button" onClick={loadOlder} disabled={loading}>
            Load older queries
          </button>
          {held && (
            <span className="muted small">Older queries load once every Pi-hole answers, so they stay in order.</span>
          )}
        </div>
      )}
      {!page && loading && <div className="muted top-gap">Loading…</div>}
    </>
  );
}
