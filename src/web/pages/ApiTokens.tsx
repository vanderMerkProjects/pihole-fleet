import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { NavLink } from 'react-router-dom';
import {
  addedAccess,
  API_SCOPE_INFO,
  type ApiScope,
  type ApiTokenCreated,
  type ApiTokenInput,
  type ApiTokenSettingsView,
  type ApiTokenUpdate,
  type ApiTokenView,
  type TokenAccess,
} from '../../shared/api.js';
import type { SiteSettingsView } from '../../shared/types.js';
import { getJson, postJson, sendJson } from '../api';
import { ErrorBox, Modal, useBusy } from '../components';

const EXPIRY: { label: string; days: number | null }[] = [
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: '1 year', days: 365 },
  { label: 'Never', days: null },
];

function day(iso: string | null): string {
  return iso ? new Date(iso).toLocaleDateString() : '—';
}

function scopeLabel(scope: ApiScope): string {
  return API_SCOPE_INFO.find((s) => s.scope === scope)?.label ?? scope;
}

// API tokens for scripts and other tools (/api/v1). Tokens from the config
// file are listed read-only; the others are stored by the app, as a hash.
export function ApiTokens() {
  const [view, setView] = useState<ApiTokenSettingsView | null>(null);
  const [sites, setSites] = useState<SiteSettingsView | null>(null);
  const [editing, setEditing] = useState<ApiTokenView | 'new' | null>(null);
  const [created, setCreated] = useState<ApiTokenCreated | null>(null);
  const { busy, error, run } = useBusy();

  const load = useCallback(async () => {
    const loaded = await run(() =>
      Promise.all([getJson<ApiTokenSettingsView>('/api/admin/tokens'), getJson<SiteSettingsView>('/api/site-settings')])
    );
    if (!loaded) return;
    setView(loaded[0]);
    setSites(loaded[1]);
  }, [run]);
  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (t: ApiTokenView) => {
    if (!window.confirm(`Remove the token "${t.name}"? Anything using it stops working at once.`)) return;
    if (await run(() => sendJson('DELETE', `/api/admin/tokens/${encodeURIComponent(t.name)}`))) await load();
  };

  const replace = async (t: ApiTokenView) => {
    const question = `Replace the value of "${t.name}"? The old value stops working at once, so anything using it needs the new one. Name, scopes, sites and end date stay.`;
    if (!window.confirm(question)) return;
    const c = await run(async () => {
      try {
        return await postJson<ApiTokenCreated>(`/api/admin/tokens/${encodeURIComponent(t.name)}/replace`, { revision: t.revision });
      } catch (e) {
        // It may have changed: show it as it is now, next to the error.
        const now = await getJson<ApiTokenSettingsView>('/api/admin/tokens').catch(() => null);
        if (now) setView(now);
        throw e;
      }
    });
    if (!c) return;
    setCreated(c);
    await load();
  };

  const several = sites !== null && sites.sites.length > 1;
  // A token that names no site belongs to the original one: when that is gone,
  // the choice is needed for the one site that is left too.
  const choose = sites !== null && (several || !sites.sites.some((s) => s.id === sites.original));
  const siteText = (t: ApiTokenView) => {
    if (t.sites === 'all') return 'all';
    // A token that names no site belongs to the original one.
    const ids = t.sites ?? (sites ? [sites.original] : []);
    return ids.map((id) => sites?.sites.find((s) => s.id === id)?.name ?? id).join(', ');
  };

  return (
    <>
      <header className="page-head">
        <h1>API tokens</h1>
        <button type="button" className="primary" disabled={busy || !view} onClick={() => { setEditing('new'); }}>
          New token
        </button>
      </header>
      <ErrorBox error={error} />
      {view && view.warnings.length > 0 && (
        <div className="note small">
          {view.warnings.map((w) => (
            <div key={w}>{w}</div>
          ))}
        </div>
      )}
      {view && view.tokens.length === 0 && <div className="card muted">No tokens yet.</div>}
      {view && view.tokens.length > 0 && (
        <div className="table-wrap card">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Scopes</th>
                {choose && <th>Sites</th>}
                <th>Created</th>
                <th>Expires</th>
                <th>Last used</th>
                <th>Set by</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {view.tokens.map((t) => (
                <tr key={t.name}>
                  <td>
                    <b>{t.name}</b>
                  </td>
                  <td>
                    {t.scopes.map((s) => (
                      <span key={s} className="tag">
                        {scopeLabel(s)}
                      </span>
                    ))}
                  </td>
                  {choose && <td>{siteText(t)}</td>}
                  <td className="nowrap" title={t.createdBy ? `by ${t.createdBy}` : undefined}>
                    {day(t.created)}
                  </td>
                  <td className="nowrap">{t.expired ? <span className="tag deny">expired</span> : t.expires ? day(t.expires) : 'never'}</td>
                  <td className="nowrap" title="Since the app started">
                    {t.lastUsed ? new Date(t.lastUsed).toLocaleString() : '—'}
                  </td>
                  <td>{t.source === 'env' ? <span className="tag">config file</span> : <span className="tag allow">this app</span>}</td>
                  <td className="nowrap">
                    {t.source === 'app' && (
                      <div className="row gap end">
                        <button type="button" disabled={busy || !sites} onClick={() => { setEditing(t); }}>
                          Edit
                        </button>
                        <button
                          type="button"
                          disabled={busy || t.expired}
                          title={t.expired ? 'It has expired: make a new token instead' : 'A new value with the same access, for when the token has leaked'}
                          onClick={() => void replace(t)}
                        >
                          Replace token
                        </button>
                        <button type="button" className="danger" disabled={busy} onClick={() => void remove(t)}>
                          Remove
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        Send a token as <span className="mono">Authorization: Bearer pft_…</span> to <span className="mono">/api/v1</span>. Each
        route needs one scope; see the <NavLink to="/api-docs">API docs</NavLink>.
      </p>
      {editing && sites && (
        <TokenForm
          existing={editing === 'new' ? null : editing}
          all={sites}
          choose={choose}
          names={view?.tokens.filter((t) => t !== editing).map((t) => t.name.toLowerCase()) ?? []}
          onClose={() => {
            setEditing(null);
            void load();
          }}
          onSaved={(c) => {
            setEditing(null);
            if (c) setCreated(c);
            void load();
          }}
        />
      )}
      {created && <CreatedToken created={created} onClose={() => { setCreated(null); }} />}
    </>
  );
}

function TokenForm({
  existing,
  names,
  all,
  choose,
  onClose,
  onSaved,
}: {
  existing: ApiTokenView | null;
  // Of the other tokens.
  names: string[];
  all: SiteSettingsView;
  // False while there is one site, and so nothing to choose.
  choose: boolean;
  onClose: () => void;
  // With the token when it is new.
  onSaved: (c: ApiTokenCreated | null) => void;
}) {
  // What the token can do now. One that names no site has the original one.
  const [before] = useState<TokenAccess>(() => ({ scopes: existing?.scopes ?? [], sites: existing ? (existing.sites ?? [all.original]) : [] }));
  const known = all.sites.map((s) => s.id);
  // One it has that is gone can still be taken away.
  const gone = before.sites === 'all' ? [] : before.sites.filter((id) => !known.includes(id));
  // To choose from, also when all it has is gone and one site is left.
  const sites = choose || gone.length > 0 ? [...all.sites, ...gone.map((id) => ({ id, name: id, instances: ['no longer exists'] }))] : null;
  const [chosen, setChosen] = useState<string[]>(before.sites === 'all' ? known : before.sites);
  const [name, setName] = useState(existing?.name ?? '');
  const [scopes, setScopes] = useState<ApiScope[]>(existing?.scopes ?? ['read']);
  // The added access to confirm, once Save is clicked.
  const [asking, setAsking] = useState<TokenAccess | null>(null);
  const [days, setDays] = useState<number | null>(90);
  const { busy, error, run } = useBusy();
  // Such a token could move any Pi-hole into its own sites.
  const managesSites = scopes.includes('sites');
  const taken = names.includes(name.trim().toLowerCase());
  // Stays open while the token is being made, so its answer has a form to close.
  const close = () => {
    if (!busy) onClose();
  };

  const toggle = (s: ApiScope, on: boolean) => {
    setScopes((cur) => (on ? [...cur, s] : cur.filter((x) => x !== s)));
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (existing) {
      const after: TokenAccess = { scopes, sites: managesSites ? 'all' : chosen };
      const added = addedAccess(before, after);
      if (added && !asking) {
        setAsking(added);
        return;
      }
      const input: ApiTokenUpdate = {
        revision: existing.revision,
        name: name.trim(),
        scopes,
        ...(managesSites ? { sites: 'all' as const } : sites ? { sites: chosen } : {}),
        ...(added ? { confirmed: added } : {}),
      };
      if (await run(() => sendJson('PUT', `/api/admin/tokens/${encodeURIComponent(existing.name)}`, input))) onSaved(null);
      return;
    }
    const input: ApiTokenInput = { name: name.trim(), scopes, expiresInDays: days, ...(sites ? { sites: managesSites ? 'all' : chosen } : {}) };
    const c = await run(() => postJson<ApiTokenCreated>('/api/admin/tokens', input));
    if (c) onSaved(c);
  };

  if (asking && existing) {
    const back = () => {
      if (!busy) setAsking(null);
    };
    return (
      <Modal key="confirm" title={`Give "${existing.name}" more access?`} onClose={back}>
        <form className="form" onSubmit={(e) => void save(e)}>
          <p className="small">Anything that has this token gets this too, at once:</p>
          <div className="host-list several">
            <ul>
              {API_SCOPE_INFO.filter((s) => asking.scopes.includes(s.scope)).map((s) => (
                <li key={s.scope}>
                  Scope: {s.label}
                  <div className="added-about">{s.description}</div>
                </li>
              ))}
              {asking.sites === 'all' ? (
                <li>
                  All sites
                  <div className="added-about">Also the ones added later.</div>
                </li>
              ) : (
                asking.sites.map((id) => {
                  const s = all.sites.find((x) => x.id === id);
                  return (
                    <li key={id}>
                      Site: {s?.name ?? id}
                      {s && s.instances.length > 0 && <div className="added-about">{s.instances.join(', ')}</div>}
                    </li>
                  );
                })
              )}
            </ul>
          </div>
          <ErrorBox error={error} />
          <div className="row gap end">
            <button type="button" onClick={back} disabled={busy}>
              Back
            </button>
            <button type="submit" className="primary" disabled={busy}>
              Add this access
            </button>
          </div>
        </form>
      </Modal>
    );
  }

  return (
    <Modal key="form" title={existing ? `Edit "${existing.name}"` : 'New API token'} onClose={close}>
      <form className="form" onSubmit={(e) => void save(e)}>
        <label>
          Name
          <input
            value={name}
            onChange={(e) => { setName(e.target.value); }}
            pattern="[A-Za-z0-9][A-Za-z0-9 ._\-]{0,63}"
            title="1 to 64 letters, digits, spaces, dots, dashes or underscores"
            placeholder="home-assistant"
            maxLength={64}
            required
          />
        </label>
        {taken && <p className="small">There already is a token with this name.</p>}
        <fieldset className="group">
          <legend>Scopes</legend>
          {API_SCOPE_INFO.map((s) => (
            <label key={s.scope} className="inline">
              <input type="checkbox" checked={scopes.includes(s.scope)} onChange={(e) => { toggle(s.scope, e.target.checked); }} />{' '}
              <span>
                <b>{s.label}</b> <span className="muted small">{s.description}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {sites && (
          <fieldset className="group">
            <legend>Sites</legend>
            {managesSites && <p className="muted small">All sites, because this token can change them.</p>}
            {sites.map((s) => (
              <label key={s.id} className="inline">
                <input
                  type="checkbox"
                  checked={managesSites || chosen.includes(s.id)}
                  disabled={managesSites}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setChosen((cur) => (on ? [...cur, s.id] : cur.filter((x) => x !== s.id)));
                  }}
                />{' '}
                {s.name} <span className="muted small">{s.instances.join(', ')}</span>
              </label>
            ))}
          </fieldset>
        )}
        {!existing && (
        <label>
          Expires after
          <select
            value={days === null ? 'never' : String(days)}
            onChange={(e) => { setDays(e.target.value === 'never' ? null : Number(e.target.value)); }}
          >
            {EXPIRY.map((x) => (
              <option key={x.label} value={x.days === null ? 'never' : String(x.days)}>
                {x.label}
              </option>
            ))}
          </select>
        </label>
        )}
        <ErrorBox error={error} />
        <div className="row gap end">
          <button type="button" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || scopes.length === 0 || taken || (sites !== null && !managesSites && chosen.length === 0)}>
            {existing ? 'Save' : 'Create token'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function CreatedToken({ created, onClose }: { created: ApiTokenCreated; onClose: () => void }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  // Browsers offer the clipboard only on https (and localhost).
  const canCopy = 'clipboard' in navigator && window.isSecureContext;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(created.token);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <Modal title={`Token "${created.name}"`} onClose={onClose}>
      <div className="form">
        <p>Copy the token now. It is not stored, so it can't be shown again.</p>
        <input className="mono" readOnly value={created.token} onFocus={(e) => { e.target.select(); }} aria-label="API token" />
        {(!canCopy || copied === false) && <p className="small">Select the token and copy it with Ctrl+C (or ⌘C).</p>}
        <div className="row gap end">
          {canCopy && (
            <button type="button" onClick={() => void copy()}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          )}
          <button type="button" className="primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </Modal>
  );
}
