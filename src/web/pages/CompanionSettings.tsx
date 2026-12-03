import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  CompanionAuthFields,
  CompanionAuthInput,
  CompanionEndpointInput,
  CompanionEndpointSettingsView,
  CompanionKind,
  CompanionSettingsView,
  CompanionTargetFields,
  CompanionTargetInput,
} from '../../shared/types.js';
import { getJson, postJson, sendJson } from '../api';
import { ErrorBox, InstancePicker, Modal, type Selection, useBusy } from '../components';
import { useInstances } from '../instances';

const kindLabel = (k: CompanionKind) => (k === 'unbound' ? 'Unbound' : 'dnsdist');

// The Unbound and dnsdist endpoints whose stats the app shows, and the
// Prometheus server some of them are read from. Settings from the environment
// or config file are read-only here; the others are stored by the app.
export function CompanionSettings({ onChanged }: { onChanged: () => Promise<void> }) {
  const [view, setView] = useState<CompanionSettingsView | null>(null);
  const [editing, setEditing] = useState<CompanionEndpointSettingsView | 'new' | null>(null);
  const { busy, error, run } = useBusy();

  const load = useCallback(async () => {
    const v = await run(() => getJson<CompanionSettingsView>('/api/admin/companions'));
    if (v) setView(v);
  }, [run]);
  useEffect(() => {
    void load();
  }, [load]);

  // The stats page shows up once there is an endpoint, and goes with the last.
  const changed = async (from?: CompanionEndpointSettingsView | 'new') => {
    setEditing((current) => (from !== undefined && current === from ? null : current));
    await load();
    await onChanged();
  };
  const remove = async (name: string) => {
    if (!window.confirm(`Remove ${name}? Its stats history in this app goes with it.`)) return;
    if (await run(() => sendJson('DELETE', `/api/admin/companions/endpoints/${encodeURIComponent(name)}`))) await changed();
  };

  return (
    <>
      <header className="page-head">
        <h1>Unbound &amp; dnsdist settings</h1>
        <div className="row gap">
          {view && view.endpoints.length > 0 && (
            <Link className="button" to="/companions">
              Stats
            </Link>
          )}
          <button type="button" className="primary" disabled={busy || !view || editing !== null} onClick={() => { setEditing('new'); }}>
            Add endpoint
          </button>
        </div>
      </header>
      <ErrorBox error={error} />
      {view && view.warnings.length > 0 && (
        <div className="note small">
          {view.warnings.map((w) => (
            <div key={w}>{w}</div>
          ))}
        </div>
      )}
      {view && view.endpoints.length === 0 && (
        <div className="card muted">
          No endpoints yet. Add an unbound_exporter or dnsdist /metrics address, or read them from Prometheus.
        </div>
      )}
      {view && view.endpoints.length > 0 && (
        <div className="table-wrap card">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Kind</th>
                <th>Read from</th>
                <th>Pi-holes</th>
                <th>Set by</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {view.endpoints.map((e) => (
                <tr key={e.name}>
                  <td>
                    <b>{e.name}</b>
                  </td>
                  <td>{kindLabel(e.kind)}</td>
                  <td className="mono wrap-any">
                    {e.read === 'prometheus' && <span className="tag">Prometheus</span>} {e.target}
                  </td>
                  <td>{e.instances.length ? e.instances.join(', ') : 'all'}</td>
                  <td>{e.source === 'env' ? <span className="tag">environment</span> : <span className="tag allow">this app</span>}</td>
                  <td className="nowrap">
                    {e.source === 'app' && (
                      <div className="row gap end">
                        <button type="button" disabled={busy || editing !== null} onClick={() => { setEditing(e); }}>
                          Edit
                        </button>
                        <button type="button" className="danger" disabled={busy || editing !== null} onClick={() => void remove(e.name)}>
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
      {view && <PrometheusCard view={view} onChanged={() => void changed()} />}
      {editing && view && (
        <EndpointForm
          existing={editing === 'new' ? null : editing}
          hasPrometheus={view.prometheus !== null}
          onClose={() => { setEditing(null); }}
          onSaved={() => void changed(editing)}
        />
      )}
    </>
  );
}

function PrometheusCard({ view, onChanged }: { view: CompanionSettingsView; onChanged: () => void }) {
  const p = view.prometheus;
  const [open, setOpen] = useState(false);
  const { busy, error, run } = useBusy();

  if (p?.source === 'env') {
    return (
      <div className="card top-gap">
        <strong>Prometheus server</strong>
        <p className="mono wrap-any">{p.url}</p>
        <p className="muted small">Set in the environment or config file; change it there.</p>
      </div>
    );
  }
  const remove = async () => {
    if (!window.confirm('Remove the Prometheus server?')) return;
    if (await run(() => sendJson('DELETE', '/api/admin/companions/prometheus'))) onChanged();
  };
  return (
    <div className="card top-gap">
      <div className="row gap between">
        <strong>Prometheus server</strong>
        {!open && (
          <div className="row gap">
            <button type="button" disabled={busy} onClick={() => { setOpen(true); }}>
              {p ? 'Edit' : 'Set up'}
            </button>
            {p && (
              <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
                Remove
              </button>
            )}
          </div>
        )}
      </div>
      {!open && <p className={p ? 'mono wrap-any' : 'muted small'}>{p ? p.url : 'Only needed for endpoints read from Prometheus.'}</p>}
      <ErrorBox error={error} />
      {open && (
        <TargetEditor
          fields={p?.fields ?? null}
          placeholder="http://prometheus:9090"
          testPath="/api/admin/companions/prometheus/test"
          save={(t) => sendJson('PUT', '/api/admin/companions/prometheus', t)}
          onClose={() => { setOpen(false); }}
          onSaved={() => {
            setOpen(false);
            onChanged();
          }}
        />
      )}
    </div>
  );
}

// The Prometheus server's settings, with Test and Save.
function TargetEditor({
  fields,
  placeholder,
  testPath,
  save,
  onClose,
  onSaved,
}: {
  fields: CompanionTargetFields | null;
  placeholder: string;
  testPath: string;
  save: (t: CompanionTargetInput) => Promise<unknown>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [target, setTarget] = useState(() => targetState(fields));
  const [testedFor, setTestedFor] = useState<string | null>(null);
  const { busy, error, run } = useBusy();
  const input = () => targetInput(target);
  const test = async () => {
    const t = input();
    setTestedFor(null);
    if (await run(() => postJson(testPath, t))) setTestedFor(JSON.stringify(t));
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTestedFor(null);
    if (await run(() => save(input()))) onSaved();
  };
  return (
    <form className="form" onSubmit={(e) => void submit(e)}>
      <TargetInputs value={target} onChange={setTarget} stored={fields} placeholder={placeholder} />
      <ErrorBox error={error} />
      {testedFor !== null && testedFor === JSON.stringify(input()) && <p className="small">Prometheus answered with these settings.</p>}
      <div className="row gap end">
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <button type="button" disabled={busy} onClick={() => void test()}>
          Test
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Checking…' : 'Save'}
        </button>
      </div>
    </form>
  );
}

interface TargetState {
  url: string;
  authType: CompanionAuthInput['type'];
  header: string;
  value: string;
  username: string;
  password: string;
  insecureTls: boolean;
}

function targetState(f: CompanionTargetFields | null, url = ''): TargetState {
  const a: CompanionAuthFields = f?.auth ?? { type: 'none' };
  return {
    url: f?.url ?? url,
    authType: a.type,
    header: a.type === 'header' ? a.header : 'X-API-Key',
    value: '',
    username: a.type === 'basic' ? a.username : '',
    password: '',
    insecureTls: f?.insecureTls ?? false,
  };
}

function targetInput(t: TargetState): CompanionTargetInput {
  const auth: CompanionAuthInput =
    t.authType === 'header'
      ? { type: 'header', header: t.header, ...(t.value ? { value: t.value } : {}) }
      : t.authType === 'basic'
        ? { type: 'basic', username: t.username, ...(t.password ? { password: t.password } : {}) }
        : { type: 'none' };
  return { url: t.url, auth, insecureTls: t.insecureTls };
}

function TargetInputs({
  value,
  onChange,
  stored,
  placeholder,
}: {
  value: TargetState;
  onChange: (v: TargetState) => void;
  stored: CompanionTargetFields | null;
  placeholder: string;
}) {
  const set = (patch: Partial<TargetState>) => {
    onChange({ ...value, ...patch });
  };
  // A stored secret is kept while the header or user name stays the same
  // (and the server, which the server checks).
  const a = stored?.auth;
  const keepsValue = a?.type === 'header' && a.valueSet && a.header.toLowerCase() === value.header.trim().toLowerCase();
  const keepsPassword = a?.type === 'basic' && a.passwordSet && a.username === value.username.trim();
  return (
    <>
      <label>
        URL
        <input type="url" value={value.url} onChange={(e) => { set({ url: e.target.value }); }} placeholder={placeholder} required />
      </label>
      <label>
        Credentials
        <select value={value.authType} onChange={(e) => { set({ authType: e.target.value as TargetState['authType'] }); }}>
          <option value="none">None</option>
          <option value="header">Header (API key or token)</option>
          <option value="basic">Username and password</option>
        </select>
      </label>
      {value.authType === 'header' && (
        <div className="row gap wrap">
          <label>
            Header
            <input value={value.header} onChange={(e) => { set({ header: e.target.value }); }} required maxLength={200} />
          </label>
          <label>
            Value
            <input
              type="password"
              value={value.value}
              onChange={(e) => { set({ value: e.target.value }); }}
              placeholder={keepsValue ? 'unchanged' : ''}
              required={!keepsValue}
              autoComplete="off"
            />
          </label>
        </div>
      )}
      {value.authType === 'basic' && (
        <div className="row gap wrap">
          <label>
            Username
            <input value={value.username} onChange={(e) => { set({ username: e.target.value }); }} required autoComplete="off" />
          </label>
          <label>
            Password
            <input
              type="password"
              value={value.password}
              onChange={(e) => { set({ password: e.target.value }); }}
              placeholder={keepsPassword ? 'unchanged' : ''}
              autoComplete="off"
            />
          </label>
        </div>
      )}
      <label className="inline">
        <input type="checkbox" checked={value.insecureTls} onChange={(e) => { set({ insecureTls: e.target.checked }); }} /> Accept a
        self-signed TLS certificate
      </label>
    </>
  );
}

function EndpointForm({
  existing,
  hasPrometheus,
  onClose,
  onSaved,
}: {
  existing: CompanionEndpointSettingsView | null;
  hasPrometheus: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const f = existing?.fields ?? null;
  const [name, setName] = useState(existing?.name ?? '');
  const [kind, setKind] = useState<CompanionKind>(existing?.kind ?? 'unbound');
  const [instances, setInstances] = useState<Selection>(existing?.instances.length ? existing.instances : null);
  // Pi-holes that were removed since are left out (the picker doesn't show
  // them either); none left means choosing again, not "all".
  const known = useInstances().map((i) => i.name);
  const chosen = instances === null ? null : instances.filter((n) => known.includes(n));
  const [read, setRead] = useState<'scrape' | 'prometheus'>(f?.type ?? 'scrape');
  const scrape = f?.type === 'scrape' ? f : null;
  const [target, setTarget] = useState(() => targetState(scrape));
  const [labels, setLabels] = useState<[string, string][]>(f?.type === 'prometheus' ? f.labels : [['job', ''], ['instance', '']]);
  const [testedFor, setTestedFor] = useState<string | null>(null);
  const { busy, error, run } = useBusy();

  const input = (): CompanionEndpointInput => ({
    name,
    kind,
    instances: chosen ?? [],
    source:
      read === 'scrape'
        ? { type: 'scrape', ...targetInput(target) }
        : { type: 'prometheus', labels: labels.filter(([k, v]) => k.trim() || v.trim()) },
  });
  const base = existing ? `/api/admin/companions/endpoints/${encodeURIComponent(existing.name)}` : '/api/admin/companions/endpoints';
  const test = async () => {
    const body = input();
    setTestedFor(null);
    if (await run(() => postJson(`${base}/test`, body))) setTestedFor(JSON.stringify(body));
  };
  const tested = testedFor !== null && testedFor === JSON.stringify(input());
  // Saving reads the endpoint again on the server.
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setTestedFor(null);
    const ok = existing ? await run(() => sendJson('PUT', base, input())) : await run(() => postJson(base, input()));
    if (ok) onSaved();
  };
  const setLabel = (i: number, pair: [string, string]) => {
    setLabels(labels.map((l, j) => (j === i ? pair : l)));
  };

  return (
    <Modal title={existing ? `Edit ${existing.name}` : 'Add endpoint'} onClose={onClose}>
      <form className="form" onSubmit={(e) => void save(e)}>
        <div className="row gap wrap">
          <label>
            Name
            <input value={name} onChange={(e) => { setName(e.target.value); }} disabled={existing !== null} maxLength={64} required />
          </label>
          <label>
            Kind
            <select value={kind} onChange={(e) => { setKind(e.target.value as CompanionKind); }}>
              <option value="unbound">Unbound (unbound_exporter)</option>
              <option value="dnsdist">dnsdist</option>
            </select>
          </label>
        </div>
        {existing && <p className="muted small">The name stays: the stats history goes with it.</p>}
        <InstancePicker value={instances} onChange={setInstances} label="Pi-holes it serves" />
        <fieldset className="group">
          <legend>Read from</legend>
          <label className="inline">
            <input type="radio" checked={read === 'scrape'} onChange={() => { setRead('scrape'); }} /> Its /metrics address (once a minute;
            24 hours of history)
          </label>
          <label className="inline">
            <input type="radio" checked={read === 'prometheus'} onChange={() => { setRead('prometheus'); }} /> Prometheus (up to 7 days of
            history)
          </label>
        </fieldset>
        {read === 'scrape' && (
          <TargetInputs
            value={target}
            onChange={setTarget}
            stored={scrape}
            placeholder={kind === 'unbound' ? 'http://192.168.1.2:9167/metrics' : 'http://192.168.1.2:8083/metrics'}
          />
        )}
        {read === 'scrape' && kind === 'dnsdist' && (
          <p className="muted small">
            dnsdist&apos;s webserver must allow this host in its ACL; it may also want its API key in an X-API-Key header.
          </p>
        )}
        {read === 'prometheus' && !hasPrometheus && <p className="note small">Set up the Prometheus server first (below the list).</p>}
        {read === 'prometheus' && (
          <fieldset className="group">
            <legend>Labels that select its series</legend>
            {labels.map(([k, v], i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own
              <div className="row gap" key={i}>
                <input aria-label="Label name" value={k} onChange={(e) => { setLabel(i, [e.target.value, v]); }} placeholder="instance" />
                <input aria-label="Label value" value={v} onChange={(e) => { setLabel(i, [k, e.target.value]); }} placeholder="192.168.1.2:9167" />
                <button type="button" aria-label="Remove label" onClick={() => { setLabels(labels.filter((_, j) => j !== i)); }}>
                  ×
                </button>
              </div>
            ))}
            <div>
              <button type="button" onClick={() => { setLabels([...labels, ['', '']]); }}>
                Add label
              </button>
            </div>
          </fieldset>
        )}
        <ErrorBox error={error} />
        {tested && <p className="small">Read: the endpoint answered with {kindLabel(kind)} stats.</p>}
        <div className="row gap end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" disabled={busy} onClick={() => void test()}>
            Test
          </button>
          <button type="submit" className="primary" disabled={busy || chosen?.length === 0}>
            {busy ? 'Checking…' : 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
