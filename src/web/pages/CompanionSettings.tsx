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
  CompanionView,
  PrometheusStatusView,
} from '../../shared/types.js';
import { getJson, postJson, sendJson } from '../api';
import { ErrorBox, InstancePicker, Modal, type Selection, TestPassed, timeAgo, useBusy, useTest } from '../components';
import { useInstances } from '../instances';
import { latestOnly } from '../latest';
import { COMPANION_STATE } from './Companions';

// A new endpoint, filled in from series found in Prometheus.
type Found = PrometheusStatusView['found'][number];
type Editing = CompanionEndpointSettingsView | 'new' | { found: Found };

const kindLabel = (k: CompanionKind) => (k === 'unbound' ? 'Unbound' : 'dnsdist');

// The Unbound and dnsdist endpoints whose stats the app shows, and the
// Prometheus server some of them are read from. Settings from the environment
// or config file are read-only here; the others are stored by the app.
export function CompanionSettings({ onChanged }: { onChanged: () => Promise<void> }) {
  const [view, setView] = useState<CompanionSettingsView | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  // What each endpoint reads now; empty until known.
  const [states, setStates] = useState<CompanionView[]>([]);
  const { busy, error, run } = useBusy();

  // Only fills the Status column, so a failure just leaves that empty.
  const [startStates] = useState(latestOnly);
  const loadStates = useCallback(async () => {
    const latest = startStates();
    const now = await getJson<CompanionView[]>('/api/companions').catch(() => []);
    if (latest()) setStates(now);
  }, [startStates]);
  const load = useCallback(async () => {
    const v = await run(() => getJson<CompanionSettingsView>('/api/admin/companions'));
    if (v) setView(v);
    await loadStates();
  }, [run, loadStates]);
  useEffect(() => {
    void load();
    const t = setInterval(() => void loadStates(), 60_000);
    return () => { clearInterval(t); };
  }, [load, loadStates]);

  // The stats page shows up once there is an endpoint, and goes with the last.
  const changed = async (from?: Editing) => {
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
                <th>Status</th>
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
                  <td>
                    <EndpointState state={states.find((s) => s.name === e.name)} />
                  </td>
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
      {view && <PrometheusCard view={view} onChanged={() => void changed()} adding={editing !== null} onAdd={(found) => { setEditing({ found }); }} />}
      {editing && view && (
        <EndpointForm
          existing={editing === 'new' || 'found' in editing ? null : editing}
          found={editing !== 'new' && 'found' in editing ? editing.found : null}
          hasPrometheus={view.prometheus !== null}
          onClose={() => { setEditing(null); }}
          onSaved={() => void changed(editing)}
        />
      )}
    </>
  );
}

function EndpointState({ state }: { state: CompanionView | undefined }) {
  if (!state) return <span className="muted">—</span>;
  const { dot, text } = COMPANION_STATE[state.state];
  return (
    <>
      <span className={`dot ${dot}`} />
      {text}
      {state.checkedAt !== null && <span className="muted small"> · {timeAgo(state.checkedAt)}</span>}
      {state.error && <div className="warn-text small">{state.error}</div>}
    </>
  );
}

// Whether the server answers, and which Unbound and dnsdist series it has:
// without an endpoint that reads them, nothing else in the app shows that.
function PrometheusStatus({ view, adding, onAdd }: { view: CompanionSettingsView; adding: boolean; onAdd: (f: Found) => void }) {
  const [status, setStatus] = useState<PrometheusStatusView | null>(null);
  const { busy, run } = useBusy();
  const [error, setError] = useState<unknown>(null);
  // Only the newest answer counts: an older one may not know a new endpoint.
  const [startCheck] = useState(latestOnly);
  const check = useCallback(async () => {
    const latest = startCheck();
    await run(async () => {
      try {
        const s = await getJson<PrometheusStatusView | null>('/api/admin/companions/prometheus/status');
        if (!latest()) return;
        setStatus(s);
        setError(null);
      } catch (e) {
        if (latest()) setError(e);
      }
    });
  }, [run, startCheck]);
  // Again when the server or the endpoints change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: checks again on a change of view
  useEffect(() => {
    void check();
    const t = setInterval(() => void check(), 60_000);
    return () => { clearInterval(t); };
  }, [check, view]);
  if (error) return <ErrorBox error={error} />;
  if (!status) return <p className="muted small">Checking…</p>;
  return (
    <>
      <div className="row gap wrap">
        <span>
          <span className={`dot ${status.ok ? 'ok' : 'bad'}`} />
          <b>{status.ok ? 'Connected' : 'Not answering'}</b> <span className="muted small">· {timeAgo(status.checkedAt)}</span>
        </span>
        <button type="button" disabled={busy} onClick={() => void check()}>
          {busy ? 'Checking…' : 'Check again'}
        </button>
      </div>
      {status.error && <div className="error-box">{status.error}</div>}
      {status.ok && status.found.length === 0 && (
        <p className="note small">
          It has no Unbound or dnsdist metrics yet. Let Prometheus scrape unbound_exporter or dnsdist, then check again.
        </p>
      )}
      {status.found.length > 0 && (
        <div className="table-wrap top-gap">
          <table className="compact">
            <thead>
              <tr>
                <th>Found in Prometheus</th>
                <th>Labels</th>
                <th>Shown as</th>
              </tr>
            </thead>
            <tbody>
              {status.found.map((f) => (
                <tr key={JSON.stringify([f.kind, f.labels])}>
                  <td>{kindLabel(f.kind)}</td>
                  <td className="mono wrap-any">{f.labels.map(([k, v]) => `${k}="${v}"`).join(', ')}</td>
                  <td>
                    {f.usedBy ?? (
                      <button type="button" disabled={adding} onClick={() => { onAdd(f); }}>
                        Add
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function PrometheusCard({
  view,
  adding,
  onChanged,
  onAdd,
}: {
  view: CompanionSettingsView;
  // An endpoint form is open.
  adding: boolean;
  onChanged: () => void;
  onAdd: (f: Found) => void;
}) {
  const p = view.prometheus;
  const [open, setOpen] = useState(false);
  const { busy, error, run } = useBusy();

  if (p?.source === 'env') {
    return (
      <div className="card top-gap">
        <h2>Prometheus server</h2>
        <p className="mono wrap-any">{p.url}</p>
        <PrometheusStatus view={view} adding={adding} onAdd={onAdd} />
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
        <h2>Prometheus server</h2>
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
      {!open && p && <PrometheusStatus view={view} adding={adding} onAdd={onAdd} />}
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
  const { busy, error, run } = useBusy();
  const input = () => targetInput(target);
  const { test, testing, tested, reset } = useTest(run, input, (v) => postJson(testPath, v));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    reset();
    if (await run(() => save(input()))) onSaved();
  };
  return (
    <form className="form" onSubmit={(e) => void submit(e)}>
      <TargetInputs value={target} onChange={setTarget} stored={fields} placeholder={placeholder} />
      <ErrorBox error={error} />
      {tested && <TestPassed title="Connection works">Prometheus answers queries at this address.</TestPassed>}
      <div className="row gap end">
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <button type="button" disabled={busy} onClick={() => void test()}>
          {testing ? 'Testing…' : 'Test'}
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy && !testing ? 'Checking…' : 'Save'}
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

// "unbound 192.0.2.10" for a target 192.0.2.10:9167.
function foundName(f: Found | null): string {
  if (!f) return '';
  const instance = f.labels.find(([k]) => k === 'instance')?.[1].replace(/:\d+$/, '') ?? '';
  return `${f.kind} ${instance}`.trim().slice(0, 64);
}

function EndpointForm({
  existing,
  found,
  hasPrometheus,
  onClose,
  onSaved,
}: {
  existing: CompanionEndpointSettingsView | null;
  found: Found | null;
  hasPrometheus: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const f = existing?.fields ?? null;
  const [name, setName] = useState(existing?.name ?? foundName(found));
  const [kind, setKind] = useState<CompanionKind>(existing?.kind ?? found?.kind ?? 'unbound');
  const [instances, setInstances] = useState<Selection>(existing?.instances.length ? existing.instances : null);
  // Pi-holes that were removed since are left out (the picker doesn't show
  // them either); none left means choosing again, not "all".
  const known = useInstances().map((i) => i.name);
  const chosen = instances === null ? null : instances.filter((n) => known.includes(n));
  const [read, setRead] = useState<'scrape' | 'prometheus'>(f?.type ?? (found ? 'prometheus' : 'scrape'));
  const scrape = f?.type === 'scrape' ? f : null;
  const [target, setTarget] = useState(() => targetState(scrape));
  const [labels, setLabels] = useState<[string, string][]>(f?.type === 'prometheus' ? f.labels : (found?.labels ?? [['job', ''], ['instance', '']]));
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
  const { test, testing, tested, reset } = useTest(run, input, (v) => postJson(`${base}/test`, v));
  // Saving reads the endpoint again on the server.
  const save = async (e: FormEvent) => {
    e.preventDefault();
    reset();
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
        {tested && <TestPassed title="Endpoint works">It answered with {kindLabel(kind)} stats.</TestPassed>}
        <div className="row gap end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" disabled={busy} onClick={() => void test()}>
            {testing ? 'Testing…' : 'Test'}
          </button>
          <button type="submit" className="primary" disabled={busy || chosen?.length === 0}>
            {busy && !testing ? 'Checking…' : 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
