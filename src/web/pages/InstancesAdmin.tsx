import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { InstanceInput, InstanceView, SiteSettingsView } from '../../shared/types.js';
import { getJson, postJson, sendJson } from '../api';
import { ErrorBox, Modal, TestPassed, useBusy, useTest } from '../components';
import { SitesCard } from './SitesCard';

// The Pi-hole instances this app manages. Instances from the environment or
// config file are read-only here; the others are stored by the app.
export function InstancesAdmin({ onChanged }: { onChanged: () => Promise<void> }) {
  const [list, setList] = useState<InstanceView[] | null>(null);
  const [sites, setSites] = useState<SiteSettingsView | null>(null);
  const [editing, setEditing] = useState<InstanceView | 'new' | null>(null);
  const { busy, error, run } = useBusy();

  const load = useCallback(async () => {
    const loaded = await run(() =>
      Promise.all([getJson<InstanceView[]>('/api/admin/instances'), getJson<SiteSettingsView>('/api/site-settings')])
    );
    if (!loaded) return;
    setList(loaded[0]);
    setSites(loaded[1]);
  }, [run]);
  useEffect(() => {
    void load();
  }, [load]);

  const changed = async () => {
    setEditing(null);
    await load();
    await onChanged();
  };
  const remove = async (name: string) => {
    if (!window.confirm(`Remove ${name} from this app? The Pi-hole itself is not changed.`)) return;
    if (await run(() => sendJson('DELETE', `/api/admin/instances/${encodeURIComponent(name)}`))) await changed();
  };

  const siteName = (id: string) => sites?.sites.find((s) => s.id === id)?.name ?? id;
  const several = sites !== null && (sites.sites.length > 1 || (list ?? []).some((i) => i.site === null));
  const move = async (i: InstanceView, site: string) => {
    const question =
      `Move ${i.name} to the site "${siteName(site)}"? The Pi-hole itself is not changed. ` +
      'Sync jobs that would then copy between sites stop until you change them, and API tokens limited to a site gain or lose this instance.';
    if (i.site !== null && !window.confirm(question)) return;
    if (await run(() => sendJson('PUT', `/api/instances/${encodeURIComponent(i.name)}/site`, { site }))) await changed();
  };

  return (
    <>
      <header className="page-head">
        <h1>Pi-hole instances</h1>
        <button type="button" className="primary" disabled={!sites} onClick={() => { setEditing('new'); }}>
          Add instance
        </button>
      </header>
      <ErrorBox error={error} />
      {list && list.length === 0 && <div className="card muted">No instances yet. Add your Pi-holes to start.</div>}
      {list && list.length > 0 && (
        <div className="table-wrap card">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Address</th>
                {several && <th>Site</th>}
                <th>DNS check</th>
                <th>Set by</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((i) => (
                <tr key={i.name}>
                  <td>
                    <b>{i.name}</b>
                  </td>
                  <td className="mono wrap-any">
                    {i.url}
                    {i.insecureTls && <span className="tag">self-signed TLS</span>}
                  </td>
                  {several && (
                    <td>
                      <select
                        aria-label={`Site of ${i.name}`}
                        value={i.site ?? ''}
                        disabled={busy || i.siteFixed}
                        title={i.siteFixed ? 'Set in the config file' : undefined}
                        onChange={(e) => void move(i, e.target.value)}
                      >
                        {i.site === null && (
                          <option value="" disabled>
                            Unassigned
                          </option>
                        )}
                        {sites.sites.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    </td>
                  )}
                  <td className="mono">{i.dnsAddress ?? '—'}</td>
                  <td>{i.source === 'env' ? <span className="tag">environment</span> : <span className="tag allow">this app</span>}</td>
                  <td className="nowrap">
                    {i.source === 'app' && (
                      <div className="row gap end">
                        <button type="button" onClick={() => { setEditing(i); }}>
                          Edit
                        </button>
                        <button type="button" className="danger" disabled={busy} onClick={() => void remove(i.name)}>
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
        Use a Pi-hole app password (Settings → Web interface / API → Configure app password). Changing Pi-hole settings
        from this app also needs <span className="mono">webserver.api.app_sudo</span> switched on in that Pi-hole.
      </p>
      {sites && <SitesCard view={sites} onChanged={changed} />}
      {editing && (
        <InstanceForm
          sites={several ? sites.sites : null}
          existing={editing === 'new' ? null : editing}
          onClose={() => { setEditing(null); }}
          onSaved={() => void changed()}
        />
      )}
    </>
  );
}

function InstanceForm({
  existing,
  sites,
  onClose,
  onSaved,
}: {
  existing: InstanceView | null;
  // To choose from for a new instance; null while there is one site.
  sites: SiteSettingsView['sites'] | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [site, setSite] = useState('');
  const [name, setName] = useState(existing?.name ?? '');
  const [url, setUrl] = useState(existing?.url ?? '');
  const [password, setPassword] = useState('');
  const [insecureTls, setInsecureTls] = useState(existing?.insecureTls ?? false);
  const [dnsAddress, setDnsAddress] = useState(existing?.dnsAddress ?? '');
  const { busy, error, run } = useBusy();

  const input = (): InstanceInput => ({
    name,
    url,
    insecureTls,
    ...(password ? { password } : {}),
    ...(dnsAddress.trim() ? { dnsAddress } : {}),
    ...(!existing && site ? { site } : {}),
  });
  const { test, testing, tested, reset } = useTest(run, input, (v) => postJson('/api/admin/instances/test', v));
  // Saving tests the connection again on the server.
  const save = async (e: FormEvent) => {
    e.preventDefault();
    reset();
    const ok = existing
      ? await run(() => sendJson('PUT', `/api/admin/instances/${encodeURIComponent(existing.name)}`, input()))
      : await run(() => postJson('/api/admin/instances', input()));
    if (ok) onSaved();
  };

  return (
    <Modal title={existing ? `Edit ${existing.name}` : 'Add instance'} onClose={onClose}>
      <form className="form" onSubmit={(e) => void save(e)}>
        <label>
          Name
          <input
            value={name}
            onChange={(e) => { setName(e.target.value); }}
            disabled={existing !== null}
            pattern="[^\|,]+"
            title="Names cannot contain | or ,"
            maxLength={64}
            required
          />
        </label>
        {existing && <p className="muted small">The name stays: sync jobs and backups refer to it.</p>}
        {!existing && sites && (
          <label>
            Site
            <select value={site} onChange={(e) => { setSite(e.target.value); }} required>
              <option value="" disabled>
                Choose a site
              </option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Address
          <input type="url" value={url} onChange={(e) => { setUrl(e.target.value); }} placeholder="http://192.168.1.2" required />
        </label>
        <label>
          App password
          <input
            type="password"
            value={password}
            onChange={(e) => { setPassword(e.target.value); }}
            placeholder={existing?.passwordSet ? 'unchanged' : ''}
            autoComplete="off"
          />
        </label>
        <label className="inline">
          <input type="checkbox" checked={insecureTls} onChange={(e) => { setInsecureTls(e.target.checked); }} /> Accept a
          self-signed TLS certificate
        </label>
        <label>
          DNS address to check after a restart (optional)
          <input value={dnsAddress} onChange={(e) => { setDnsAddress(e.target.value); }} placeholder="192.168.1.2" />
        </label>
        <ErrorBox error={error} />
        {tested && <TestPassed title="Connection works">{url} answered, and signing in worked.{existing ? '' : ' Save to add it.'}</TestPassed>}
        <div className="row gap end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" disabled={busy} onClick={() => void test()}>
            {testing ? 'Testing…' : 'Test connection'}
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy && !testing ? 'Checking…' : 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
