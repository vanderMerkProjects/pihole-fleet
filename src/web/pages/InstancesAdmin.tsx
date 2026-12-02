import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { InstanceInput, InstanceView } from '../../shared/types.js';
import { getJson, postJson, sendJson } from '../api';
import { ErrorBox, Modal, useBusy } from '../components';

// The Pi-hole instances this app manages. Instances from the environment or
// config file are read-only here; the others are stored by the app.
export function InstancesAdmin({ onChanged }: { onChanged: () => Promise<void> }) {
  const [list, setList] = useState<InstanceView[] | null>(null);
  const [editing, setEditing] = useState<InstanceView | 'new' | null>(null);
  const { busy, error, run } = useBusy();

  const load = useCallback(async () => {
    const l = await run(() => getJson<InstanceView[]>('/api/admin/instances'));
    if (l) setList(l);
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

  return (
    <>
      <header className="page-head">
        <h1>Pi-hole instances</h1>
        <button type="button" className="primary" onClick={() => { setEditing('new'); }}>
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
      {editing && (
        <InstanceForm
          existing={editing === 'new' ? null : editing}
          onClose={() => { setEditing(null); }}
          onSaved={() => void changed()}
        />
      )}
    </>
  );
}

function InstanceForm({ existing, onClose, onSaved }: { existing: InstanceView | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(existing?.name ?? '');
  const [url, setUrl] = useState(existing?.url ?? '');
  const [password, setPassword] = useState('');
  const [insecureTls, setInsecureTls] = useState(existing?.insecureTls ?? false);
  const [dnsAddress, setDnsAddress] = useState(existing?.dnsAddress ?? '');
  const [tested, setTested] = useState(false);
  const { busy, error, run } = useBusy();

  const input = (): InstanceInput => ({
    name,
    url,
    insecureTls,
    ...(password ? { password } : {}),
    ...(dnsAddress.trim() ? { dnsAddress } : {}),
  });
  const test = async () => {
    setTested(false);
    if (await run(() => postJson('/api/admin/instances/test', input()))) setTested(true);
  };
  // Saving tests the connection again on the server.
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setTested(false);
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
        {tested && <p className="small">Connected: the Pi-hole answered with these settings.</p>}
        <div className="row gap end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" disabled={busy} onClick={() => void test()}>
            Test connection
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Checking…' : 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
