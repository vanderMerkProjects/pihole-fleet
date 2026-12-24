import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { InstanceListSearch, ListSearchResult } from '../../shared/types.js';
import { ErrorBox, fmt, InstanceErrors, useBusy } from '../components';
import { useSiteGet } from '../instances';
import { latestOnly } from '../latest';

// Pi-hole's Tools → Search Lists for every instance: the allow/deny entries,
// regexes and adlists that match a domain. Other pages link here with
// ?domain= (and optionally &partial=1, &limit=).

const LIMITS = [20, 100, 1000, 10_000];
const DEFAULT_LIMIT = 20;

function limitOf(v: string | null): number {
  const n = Number(v);
  return LIMITS.includes(n) ? n : DEFAULT_LIMIT;
}

// The Allow / deny or Adlists page, filtered to one entry.
function entryLink(page: 'domains' | 'lists', search: string, type: string): string {
  return `/${page}?${new URLSearchParams({ search, type }).toString()}`;
}

export function SearchLists() {
  const [params, setParams] = useSearchParams();
  const domain = (params.get('domain') ?? '').trim();
  const partial = params.get('partial') === '1' || params.get('partial') === 'true';
  const limit = limitOf(params.get('limit'));

  const [draft, setDraft] = useState(domain);
  const [draftPartial, setDraftPartial] = useState(partial);
  const [draftLimit, setDraftLimit] = useState(limit);
  const [data, setData] = useState<ListSearchResult | null>(null);
  const { busy, error, setError, run } = useBusy();
  const [startLoad] = useState(latestOnly);
  const get = useSiteGet();

  // Back/forward and links change the URL: the form follows it.
  useEffect(() => {
    setDraft(domain);
    setDraftPartial(partial);
    setDraftLimit(limit);
  }, [domain, partial, limit]);

  const search = useCallback(
    (d: string, p: boolean, l: number) => {
      const latest = startLoad();
      if (!d) {
        setData(null);
        setError(null);
        return;
      }
      void run(async () => {
        const qs = new URLSearchParams({ domain: d, partial: String(p), limit: String(l) });
        const answer = await get<ListSearchResult>(`/api/search?${qs.toString()}`);
        if (latest()) setData(answer);
      });
    },
    [get, run, setError, startLoad]
  );

  // The URL is the search: opening a link, submitting and back/forward all
  // search through it.
  useEffect(() => {
    search(domain, partial, limit);
  }, [domain, partial, limit, search]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const d = draft.trim();
    // The same search again leaves the URL as it is: ask the Pi-holes again.
    if (d === domain && draftPartial === partial && draftLimit === limit) {
      search(domain, partial, limit);
      return;
    }
    const next = new URLSearchParams();
    if (d) next.set('domain', d);
    if (draftPartial) next.set('partial', '1');
    if (draftLimit !== DEFAULT_LIMIT) next.set('limit', String(draftLimit));
    setParams(next);
  };

  // An answer for an earlier search stays hidden while the new one loads.
  const shown = data && data.domain === domain && data.partial === partial && data.limit === limit ? data : null;

  return (
    <>
      <header className="page-head">
        <h1>Search lists</h1>
      </header>
      <form className="toolbar" onSubmit={submit}>
        <input
          type="search"
          placeholder="Domain, e.g. ads.example.com"
          value={draft}
          onChange={(e) => { setDraft(e.target.value); }}
          aria-label="Domain"
          required
        />
        <label title="Also find entries and list entries that contain the text, such as subdomains">
          <input type="checkbox" checked={draftPartial} onChange={(e) => { setDraftPartial(e.target.checked); }} /> Partial match
        </label>
        <label>
          Show up to{' '}
          <select value={draftLimit} onChange={(e) => { setDraftLimit(Number(e.target.value)); }} aria-label="Matches per kind">
            {LIMITS.map((n) => (
              <option key={n} value={n}>
                {fmt.format(n)}
              </option>
            ))}
          </select>{' '}
          of each kind
        </label>
        <button type="submit" className="primary" disabled={busy}>
          Search
        </button>
        {busy && <span className="muted">Searching…</span>}
      </form>
      <ErrorBox error={error} />
      {shown && <InstanceErrors errors={shown.errors} />}
      {shown?.instances.map((r) => <InstanceMatches key={r.instance} result={r} limit={shown.limit} />)}
    </>
  );
}

function InstanceMatches({ result, limit }: { result: InstanceListSearch; limit: number }) {
  const none = result.entries.length === 0 && result.lists.length === 0;
  return (
    <section className="card">
      <h2>
        {result.instance}{' '}
        <span className="muted small">
          {none ? 'no matches' : `${fmt.format(result.total)} match${result.total === 1 ? '' : 'es'}`}
        </span>
      </h2>
      {none && <p className="muted">Not in any allow/deny entry, regex or adlist.</p>}
      {result.truncated && (
        <p className="warn-text small">
          Only the first {fmt.format(limit)} matches of each kind are shown. Raise the limit to see the rest.
        </p>
      )}
      {result.entries.length > 0 && (
        <div className="table-wrap">
          <table className="matrix">
            <thead>
              <tr>
                <th>Allow / deny entry</th>
                <th>type</th>
                <th>groups</th>
                <th>comment</th>
              </tr>
            </thead>
            <tbody>
              {result.entries.map((e) => (
                <tr key={`${e.type}/${e.kind}/${e.domain}`}>
                  <td className="mono wrap-any">
                    <Link to={entryLink('domains', e.domain, e.type)}>{e.domain}</Link>
                  </td>
                  <td className="nowrap">
                    <span className={`tag ${e.type}`}>{e.type}</span>
                    {e.kind === 'regex' && <span className="tag">regex</span>}
                    {!e.enabled && <span className="tag">disabled</span>}
                  </td>
                  <td className="small">{e.groups.join(', ')}</td>
                  <td className="muted">{e.comment ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {result.lists.length > 0 && (
        <div className="table-wrap top-gap">
          <table className="matrix">
            <thead>
              <tr>
                <th>Adlist</th>
                <th>type</th>
                <th>matching entries</th>
                <th>groups</th>
                <th>comment</th>
              </tr>
            </thead>
            <tbody>
              {result.lists.map((l) => (
                <tr key={`${l.type}/${l.address}`}>
                  <td className="mono wrap-any">
                    <Link to={entryLink('lists', l.address, l.type)}>{l.address}</Link>
                  </td>
                  <td className="nowrap">
                    <span className={`tag ${l.type}`}>{l.type}</span>
                    {!l.enabled && <span className="tag">disabled</span>}
                  </td>
                  <td className="mono small">
                    {l.domains.map((d) => (
                      <div key={d} className="nowrap">
                        {d}
                      </div>
                    ))}
                  </td>
                  <td className="small">{l.groups.join(', ')}</td>
                  <td className="muted">{l.comment ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
