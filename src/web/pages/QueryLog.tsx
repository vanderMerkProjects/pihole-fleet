import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { own } from '../../shared/safe.js';
import type {
  DomainEntry,
  DomainType,
  InstanceResult,
  Matrix,
  QueryFilters,
  QueryLogPage,
  QueryLogRequest,
  QueryRow,
  QuerySuggestions,
} from '../../shared/types.js';
import { postJson, type Results } from '../api';
import {
  ErrorBox,
  InstanceErrors,
  Modal,
  ResultsPanel,
  useBusy,
} from '../components';
import { useInstances, useSiteGet } from '../instances';
import { type ConfirmedTargets, TargetPicker, useConfirmChange, useTargets } from '../targets';
import { latestOnly } from '../latest';
import {
  localInputToSeconds,
  DEFAULT_GROUP,
  planAddEntry,
  RANGE_PRESETS,
  type RangeChoice,
  type RangePreset,
  requestFilters,
  resolveRange,
  sameFilters,
  secondsToLocalInput,
  type TextFilter,
} from '../queryFilters';

const LIVE_MS = 2000;
const LENGTHS = [50, 100, 250, 500];
const EMPTY: QueryFilters = {};
const RECENT: RangeChoice = { preset: 'recent' };
const DAY = 86_400;

interface Span {
  from?: number;
  until?: number;
}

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

const dateLabel = (t: number) => new Date(t * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

// The allow/deny entry or adlist that decided a query, linked to its row on
// the Allow / deny or Adlists page.
function RuleNote({ row }: { row: QueryRow }) {
  const rule = row.rule;
  if (!rule) return null;
  const unknown = `Pi-hole's id for it on ${row.instance}, which no longer has it or could not be read`;
  if (rule.source === 'domain') {
    const e = rule.entry;
    if (!e) return <div className="muted small" title={unknown}>Allow/deny entry #{rule.id}</div>;
    const label = `${e.type === 'allow' ? 'Allow' : 'Deny'} ${e.kind === 'regex' ? 'regex' : 'entry'}`;
    return (
      <div className="muted small wrap-any">
        {label}{' '}
        <Link to={`/domains?search=${encodeURIComponent(e.domain)}`} className="mono" title="Show it on the Allow / deny page">
          {e.domain}
        </Link>
      </div>
    );
  }
  const e = rule.entry;
  if (!e) return <div className="muted small" title={unknown}>Adlist #{rule.id}</div>;
  return (
    <div className="muted small wrap-any">
      {e.type === 'allow' ? 'Allowlist' : 'Adlist'}{' '}
      <Link to={`/lists?search=${encodeURIComponent(e.address)}`} title="Show it on the Adlists page">
        {e.address}
      </Link>
    </div>
  );
}

export function QueryLog() {
  const instances = useInstances();
  const get = useSiteGet();
  const confirm = useConfirmChange();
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
  // The range shown: the choice, what the select shows while a custom range
  // is being typed, and the absolute times the current log was loaded with
  // (its older pages must send exactly these).
  const [range, setRange] = useState<RangeChoice>(RECENT);
  const [rangeSel, setRangeSel] = useState<RangePreset | 'custom'>('recent');
  const [custom, setCustom] = useState({ from: '', until: '' });
  const [customError, setCustomError] = useState<string | null>(null);
  const [span, setSpan] = useState<Span>({});
  const spanRef = useRef<Span>({});
  // Allow / deny from a row, and what that did.
  const [adding, setAdding] = useState<{ row: QueryRow; type: DomainType } | null>(null);
  const [added, setAdded] = useState<{ title: string; results: InstanceResult[]; retry: (i: string[]) => void } | null>(null);

  // Typing settles for a moment before the log reloads.
  useEffect(() => {
    const t = setTimeout(() => { applyFilters(requestFilters(draft, exact.current)); }, 400);
    return () => { clearTimeout(t); };
  }, [draft, applyFilters]);

  useEffect(() => {
    get<QuerySuggestions>('/api/queries/suggestions').then(setSuggestions, () => undefined);
  }, [get]);

  // The newest page works out the range from the current time; older pages
  // reuse it.
  const request = useCallback(
    (more?: QueryLogPage): QueryLogRequest => ({
      instances: view ? [view] : instances.map((i) => i.name),
      limit: length,
      filters,
      ...(more ? spanRef.current : resolveRange(range, Date.now() / 1000)),
      page: more?.next ?? undefined,
    }),
    [view, instances, length, filters, range]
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
    (markFresh: boolean) => {
      const body = request();
      return fetchPage(body, (p) => {
        spanRef.current = { from: body.from, until: body.until };
        setSpan(spanRef.current);
        const keys = p.rows.map(keyOf);
        setFresh(markFresh ? new Set(keys.filter((k) => !shown.current.has(k))) : new Set());
        shown.current = new Set(keys);
        setHeld(false);
        setPage(p);
      });
    },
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
    setSpan({});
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

  // A range is for looking back; live mode only follows the newest queries.
  const chooseRange = (sel: RangePreset | 'custom') => {
    setRangeSel(sel);
    setCustomError(null);
    if (sel === 'custom') {
      const now = Date.now() / 1000;
      setCustom((c) => (c.from ? c : { from: secondsToLocalInput(now - DAY), until: '' }));
      return;
    }
    if (sel !== 'recent') setLive(false);
    setRange({ preset: sel });
  };
  const applyCustom = () => {
    const from = localInputToSeconds(custom.from);
    const until = localInputToSeconds(custom.until);
    if (from === undefined) {
      setCustomError('Choose when the range starts.');
      return;
    }
    if (until !== undefined && until <= from) {
      setCustomError('The end must be after the start.');
      return;
    }
    setCustomError(null);
    setLive(false);
    setRange({ preset: 'custom', from, until });
  };

  // False when cancelled.
  const addFromRow = async (row: QueryRow, type: DomainType, comment: string, hosts: string[]): Promise<boolean> => {
    const verb = type === 'allow' ? 'Allow' : 'Deny';
    const target = await confirm({ title: `${verb} ${row.domain}`, hosts, action: verb });
    if (!target) return false;
    const results = await addToList(get, row.domain, type, comment, target);
    setAdded({
      title: `${verb} ${row.domain}`,
      results,
      retry: (again) => void addFromRow(row, type, comment, again).catch((e: unknown) => { setError(e); }),
    });
    return true;
  };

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
            disabled={range.preset !== 'recent'}
            title={range.preset !== 'recent' ? 'Live mode shows the newest queries: choose Recent queries' : undefined}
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
        <select
          value={rangeSel}
          onChange={(e) => { chooseRange(e.target.value as RangePreset | 'custom'); }}
          aria-label="Time range"
        >
          {RANGE_PRESETS.map((p) => (
            <option key={p.preset} value={p.preset}>
              {p.label}
            </option>
          ))}
          <option value="custom">Custom range…</option>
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

      {rangeSel === 'custom' && (
        <div className="toolbar query-range">
          <label>
            From{' '}
            <input
              type="datetime-local"
              value={custom.from}
              onChange={(e) => { setCustom((c) => ({ ...c, from: e.target.value })); }}
            />
          </label>
          <label>
            Until{' '}
            <input
              type="datetime-local"
              value={custom.until}
              onChange={(e) => { setCustom((c) => ({ ...c, until: e.target.value })); }}
            />
          </label>
          <button type="button" onClick={applyCustom}>
            Show
          </button>
          {customError && <span className="warn-text small">{customError}</span>}
        </div>
      )}

      <ErrorBox error={error} />
      {page && <InstanceErrors errors={page.errors} />}
      {added && (
        <ResultsPanel
          title={added.title}
          results={added.results}
          onRetryFailed={added.retry}
          onClose={() => { setAdded(null); }}
        />
      )}
      {span.from !== undefined && (
        <p className="muted small">
          Queries from {dateLabel(span.from)} {span.until !== undefined ? `until ${dateLabel(span.until)}` : 'until now'}.
          {span.from < Date.now() / 1000 - DAY - 60 && ' Older ones come from each Pi-hole’s long-term database, which can take a moment.'}
        </p>
      )}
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
              <th />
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
                <td>
                  <span className={`badge nowrap ${r.blocked ? 'missing' : 'same'}`} title={r.status ?? undefined}>
                    {statusLabel(r.status)}
                  </span>
                  <RuleNote row={r} />
                </td>
                <td className="nowrap">
                  {r.reply ?? '—'}
                  {r.replyMs !== null && <span className="muted small"> {r.replyMs < 10 ? r.replyMs.toFixed(1) : Math.round(r.replyMs)} ms</span>}
                </td>
                <td className="wrap-any muted">{r.upstream ?? ''}</td>
                <td className="actions">
                  <button
                    type="button"
                    className="small"
                    onClick={() => { setAdding({ row: r, type: r.blocked ? 'allow' : 'deny' }); }}
                    title={r.blocked ? 'Add an allow entry for this domain' : 'Add a deny entry for this domain'}
                  >
                    {r.blocked ? 'Allow' : 'Deny'}
                  </button>
                </td>
              </tr>
            ))}
            {page && rows.length === 0 && (
              <tr>
                <td colSpan={combined ? 9 : 8} className="muted center">
                  {filtered
                    ? 'No queries match these filters.'
                    : span.from !== undefined
                      ? 'No queries in this range.'
                      : 'No queries yet.'}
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

      {adding && (
        <AllowDenyDialog
          row={adding.row}
          type={adding.type}
          onClose={() => { setAdding(null); }}
          onSubmit={async (comment, targets) => {
            if (await addFromRow(adding.row, adding.type, comment, targets)) setAdding(null);
          }}
        />
      )}
    </>
  );
}

const COMMENT = 'Added from the query log';

const entryKey = (type: DomainType, domain: string) => `${type}/exact/${domain.toLowerCase()}`;

const UNREADABLE = 'Its allow/deny entries could not be read, so nothing was changed there.';

// The plan for adding the entry, from each target's current entries.
const planFor = (matrix: Matrix<DomainEntry>, type: DomainType, domain: string, targets: string[]) =>
  planAddEntry(matrix.rows.find((r) => r.key === entryKey(type, domain))?.entries, targets, Object.keys(matrix.errors));

// Adds an exact allow or deny entry for `domain` to the Default group of each
// target. An instance that already has the entry keeps its own comment and
// other groups; it is switched on and gets Default if it lacks either. An
// instance whose entries can't be read is left alone (and can be retried):
// adding is an upsert, and would overwrite an entry it can't see.
async function addToList(get: ReturnType<typeof useSiteGet>, domain: string, type: DomainType, comment: string, target: ConfirmedTargets): Promise<InstanceResult[]> {
  const targets = target.instances;
  const matrix = await get<Matrix<DomainEntry>>('/api/domains');
  const plan = planFor(matrix, type, domain, targets);
  const entry = (c: string | null, groups: string[]) => ({ domain, type, kind: 'exact', comment: c, groups, enabled: true });
  const apply = async (e: ReturnType<typeof entry>, instances: string[]) =>
    (await postJson<Results>('/api/domains/apply', { entries: [e], instances, crossSite: target.crossSite })).results;
  const results: InstanceResult[] = [
    ...plan.present.map((instance): InstanceResult => ({ instance, ok: true, data: { unchanged: 1 } })),
    ...plan.unreadable.map((instance): InstanceResult => ({ instance, ok: false, error: UNREADABLE })),
  ];
  const writes = [
    ...(plan.add.length ? [apply(entry(comment.trim() || null, [DEFAULT_GROUP]), plan.add)] : []),
    ...plan.update.map((u) => apply(entry(u.comment, u.groups), [u.instance])),
  ];
  for (const r of await Promise.all(writes)) results.push(...r);
  return targets.flatMap((t) => results.filter((x) => x.instance === t));
}

function AllowDenyDialog({
  row,
  type,
  onClose,
  onSubmit,
}: {
  row: QueryRow;
  type: DomainType;
  onClose: () => void;
  onSubmit: (comment: string, targets: string[]) => Promise<void>;
}) {
  const get = useSiteGet();
  // The Pi-hole that answered the query, unless several sites are in view.
  const targets = useTargets({ preset: [row.instance] });
  const [comment, setComment] = useState(COMMENT);
  const [matrix, setMatrix] = useState<Matrix<DomainEntry> | null>(null);
  const { busy, error, run } = useBusy();

  useEffect(() => {
    get<Matrix<DomainEntry>>('/api/domains').then(setMatrix, () => undefined);
  }, [get]);

  const names = targets.names;
  const entriesOf = (key: string) => matrix?.rows.find((r) => r.key === key)?.entries;
  const plan = matrix ? planFor(matrix, type, row.domain, names) : null;
  // Pi-hole lets an allow entry win over a deny entry for the same domain.
  const opposite = entriesOf(entryKey(type === 'allow' ? 'deny' : 'allow', row.domain)) ?? {};
  const allowWins = type === 'deny' ? names.filter((n) => own(opposite, n)?.enabled) : [];
  const verb = type === 'allow' ? 'Allow' : 'Deny';

  return (
    <Modal title={`${verb} ${row.domain}`} onClose={onClose}>
      <div className="form">
        <p>
          Adds an exact {type} entry for <span className="mono">{row.domain}</span> to the Default group.
        </p>
        <label>
          Comment
          <input value={comment} onChange={(e) => { setComment(e.target.value); }} />
        </label>
        <TargetPicker targets={targets} label="On" />
        {plan && plan.present.length > 0 && (
          <p className="muted small">Already there and on: {plan.present.join(', ')}.</p>
        )}
        {plan && plan.update.length > 0 && (
          <p className="muted small">
            Already there but switched off or not in the Default group, so it is switched on and added to Default,
            keeping its comment and other groups: {plan.update.map((u) => u.instance).join(', ')}.
          </p>
        )}
        {plan && plan.unreadable.length > 0 && (
          <p className="warn-text small">
            {plan.unreadable.join(', ')}: entries could not be read, so nothing will be changed there.
          </p>
        )}
        {allowWins.length > 0 && (
          <p className="warn-text small">
            {allowWins.join(', ')} also {allowWins.length > 1 ? 'have' : 'has'} an allow entry for this domain, which wins
            over a deny entry.
          </p>
        )}
        <ErrorBox error={error} />
        <div className="row gap end">
          <button type="button" onClick={onClose}>Cancel</button>
          <button
            type="button"
            className="primary"
            disabled={busy || names.length === 0}
            onClick={() => void run(() => onSubmit(comment, names))}
          >
            {busy ? 'Adding…' : verb}
          </button>
        </div>
      </div>
    </Modal>
  );
}
