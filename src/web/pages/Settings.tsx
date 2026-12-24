import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import type { ConfigOption, ConfigRow, InstanceResult, SettingsDiff } from '../../shared/types.js';
import { postJson, type Results } from '../api';
import { ErrorBox, InstanceErrors, Modal, ResultsPanel, useBusy } from '../components';
import { useInstances, useSiteGet } from '../instances';
import { latestOnly } from '../latest';
import { HostList, TargetPicker, useCrossSite, useTargets } from '../targets';
import { DhcpForm } from './settings/DhcpForm';
import { DnsForm } from './settings/DnsForm';
import { type Change, show } from './settings/form';
import { PrivacyForm } from './settings/PrivacyForm';

interface Plan {
  perInstance: Record<string, { path: string; from: unknown; to: unknown; restartsDns: boolean }[]>;
  errors: Record<string, string>;
  problems: string[];
}

const TABS = [
  { to: '/settings', label: 'All settings' },
  { to: '/settings/dns', label: 'DNS' },
  { to: '/settings/dhcp', label: 'DHCP' },
  { to: '/settings/privacy', label: 'Privacy' },
];

export function Settings() {
  const [diff, setDiff] = useState<SettingsDiff | null>(null);
  const [pending, setPending] = useState<{ changes: Change[]; targets: string[] } | null>(null);
  // A row to set, or 'pick' to choose any setting first.
  const [editing, setEditing] = useState<ConfigRow | 'pick' | null>(null);
  // The last apply's results, with its changes so failed instances can be retried.
  const [results, setResults] = useState<{ changes: Change[]; results: InstanceResult[] } | null>(null);
  // Counts loads and applies, so the guided forms start over from the new
  // values (and a readable base instance) whenever the settings are read again.
  const [generation, setGeneration] = useState(0);
  const { busy, error, run } = useBusy();
  const onAll = useLocation().pathname.replace(/\/+$/, '') === '/settings';

  // Only the newest load's answer is shown (see Entries).
  const [startLoad] = useState(latestOnly);
  const get = useSiteGet();
  const load = useCallback(async () => {
    const latest = startLoad();
    const d = await get<SettingsDiff>('/api/settings');
    if (latest()) {
      setDiff(d);
      setGeneration((n) => n + 1);
    }
  }, [get, startLoad]);
  useEffect(() => {
    void run(load);
  }, [load, run]);

  const apply = (changes: Change[], targets: string[]) => {
    setPending({ changes, targets });
  };

  return (
    <>
      <header className="page-head">
        <h1>Pi-hole settings</h1>
        <div className="row gap">
          <nav className="tabs" aria-label="Settings pages">
            {TABS.map((t) => (
              <NavLink key={t.to} to={t.to} end>
                {t.label}
              </NavLink>
            ))}
          </nav>
          {onAll && (
            <button type="button" className="primary" onClick={() => { setEditing('pick'); }} disabled={!diff}>
              Set a setting…
            </button>
          )}
          <button type="button" onClick={() => void run(load)} disabled={busy}>
            Refresh
          </button>
        </div>
      </header>
      <ErrorBox error={error} />
      {diff && <InstanceErrors errors={diff.errors} />}
      {results && (
        <ResultsPanel
          title="Apply settings"
          results={results.results}
          onRetryFailed={(failed) => { setPending({ changes: results.changes, targets: failed }); }}
          onClose={() => { setResults(null); }}
        />
      )}
      {diff && (
        <Routes>
          <Route index element={<AllSettings diff={diff} onSet={setEditing} onApply={apply} />} />
          {/* Keyed by the loads and applies, so a form starts over from the new values. */}
          <Route path="dns" element={<DnsForm key={generation} diff={diff} onApply={apply} />} />
          <Route path="dhcp" element={<DhcpForm key={generation} diff={diff} onApply={apply} />} />
          <Route path="privacy" element={<PrivacyForm key={generation} diff={diff} onApply={apply} />} />
          <Route path="*" element={<Navigate to="/settings" replace />} />
        </Routes>
      )}
      {editing && diff && (
        <SetValue
          rows={diff.rows}
          initial={editing === 'pick' ? null : editing}
          onClose={() => { setEditing(null); }}
          onNext={(change, targets) => {
            setEditing(null);
            setPending({ changes: [change], targets });
          }}
        />
      )}
      {pending && (
        <ApplyPreview
          changes={pending.changes}
          targets={pending.targets}
          onClose={() => { setPending(null); }}
          onDone={async (r) => {
            setResults({ changes: pending.changes, results: r.results });
            setPending(null);
            // A failed reload shows its error; Apply itself is done.
            await run(load);
            setGeneration((n) => n + 1);
          }}
        />
      )}
    </>
  );
}

// Every setting, compared across instances.
function AllSettings({
  diff,
  onSet,
  onApply,
}: {
  diff: SettingsDiff;
  onSet: (row: ConfigRow) => void;
  onApply: (changes: Change[], targets: string[]) => void;
}) {
  const instances = useInstances();
  const [showAll, setShowAll] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const [search, setSearch] = useState('');

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return diff.rows.filter(
      (r) => (showAll || r.differs) && (showIgnored || !r.ignored) && (!q || r.path.toLowerCase().includes(q))
    );
  }, [diff, showAll, showIgnored, search]);

  const byTopic = useMemo(() => {
    const m = new Map<string, ConfigRow[]>();
    for (const r of rows) m.set(r.topic, [...(m.get(r.topic) ?? []), r]);
    return [...m.entries()];
  }, [rows]);

  const differing = diff.rows.filter((r) => r.differs && !r.ignored).length;

  return (
    <>
      <div className="toolbar">
        <input type="search" placeholder="Filter by setting path" value={search} onChange={(e) => { setSearch(e.target.value); }} />
        <label>
          <input type="checkbox" checked={showAll} onChange={(e) => { setShowAll(e.target.checked); }} /> Show identical settings
        </label>
        <label>
          <input type="checkbox" checked={showIgnored} onChange={(e) => { setShowIgnored(e.target.checked); }} /> Show
          instance-specific settings
        </label>
        <span className="spacer" />
        <span className="muted">{differing} setting(s) differ</span>
      </div>
      {rows.length === 0 && (
        <div className="card center muted">{differing === 0 ? 'All compared settings are identical. 🎉' : 'Nothing matches the filter.'}</div>
      )}
      {byTopic.map(([topic, topicRows]) => (
        <section key={topic} className="card settings-topic">
          <h2>{topic}</h2>
          <div className="table-wrap">
            <table className="matrix settings">
              <thead>
                <tr>
                  <th>setting</th>
                  {instances.map((i) => (
                    <th key={i.name}>{i.name}</th>
                  ))}
                  <th />
                </tr>
              </thead>
              <tbody>
                {topicRows.map((r) => (
                  <tr key={r.path} className={r.differs ? 'differs' : 'same'}>
                    <td className="mono" title={r.description}>
                      {r.path.slice(topic.length + 1)}
                      {r.restartsDns && <span className="tag" title="Changing this restarts the DNS resolver">restarts DNS</span>}
                      {r.ignored && <span className="tag">instance-specific</span>}
                    </td>
                    {instances.map((i) => (
                      <td key={i.name} className="mono value">
                        <span>{show(r.values[i.name])}</span>
                        {r.envLocked.includes(i.name) && <span className="tag" title="Set by an environment variable">env</span>}
                        {r.differs && !r.secret && r.values[i.name] !== undefined && (
                          <button type="button"
                            className="small"
                            title={`Copy ${i.name}'s value to the other instances`}
                            onClick={() => {
                              onApply(
                                [{ path: r.path, fromInstance: i.name }],
                                instances.map((x) => x.name).filter((n) => n !== i.name)
                              );
                            }}
                          >
                            Use this
                          </button>
                        )}
                      </td>
                    ))}
                    <td className="actions">
                      {!r.secret && (
                        <button type="button" className="small" onClick={() => { onSet(r); }}>
                          Set…
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </>
  );
}

function SetValue({
  rows,
  initial,
  onClose,
  onNext,
}: {
  rows: ConfigRow[];
  initial: ConfigRow | null;
  onClose: () => void;
  onNext: (c: Change, targets: string[]) => void;
}) {
  const [path, setPath] = useState(initial?.path ?? '');
  const settable = useMemo(() => rows.filter((r) => !r.secret), [rows]);
  const row = initial ?? settable.find((r) => r.path === path.trim());
  const secret = !row && rows.some((r) => r.secret && r.path === path.trim());
  return (
    <Modal title={initial ? `Set ${initial.path}` : 'Set a setting'} onClose={onClose}>
      <div className="form">
        {!initial && (
          <label>
            Setting
            <input
              type="search"
              className="mono"
              list="setting-paths"
              placeholder="e.g. dns.blocking.mode"
              value={path}
              onChange={(e) => { setPath(e.target.value); }}
              onKeyDown={(e) => {
                // Escape clears what was typed (and closes the suggestions)
                // instead of closing the dialog; on an empty field it closes.
                if (e.key === 'Escape' && path) {
                  e.stopPropagation();
                  setPath('');
                }
              }}
            />
            <datalist id="setting-paths">
              {settable.map((r) => (
                <option key={r.path} value={r.path} />
              ))}
            </datalist>
          </label>
        )}
        {secret && <div className="error-box">This setting holds a secret and can&apos;t be set from here.</div>}
        {row ? (
          <ValueEditor key={row.path} row={row} onCancel={onClose} onNext={onNext} />
        ) : (
          <div className="row gap end">
            <button type="button" onClick={onClose}>Cancel</button>
          </div>
        )}
      </div>
    </Modal>
  );
}

// How a setting's value is edited, from its enum values or its current value.
type Kind = 'enum' | 'bool' | 'number' | 'text' | 'lines' | 'json';

function kindOf(row: ConfigRow, sample: unknown): Kind {
  if (row.options?.length) return 'enum';
  if (typeof sample === 'boolean') return 'bool';
  if (typeof sample === 'number') return 'number';
  if (typeof sample === 'string') return 'text';
  if (Array.isArray(sample) && sample.every((x) => typeof x === 'string')) return 'lines';
  return 'json';
}

function toText(kind: Kind, v: unknown): string {
  if (v === undefined) return '';
  if (kind === 'lines' && Array.isArray(v)) return v.join('\n');
  if (kind === 'json') return JSON.stringify(v, null, 1);
  return typeof v === 'string' ? v : JSON.stringify(v);
}

function parseValue(kind: Kind, text: string, options: ConfigOption[] = []): { value: unknown } | { error: string } {
  switch (kind) {
    case 'enum': {
      const opt = options.find((o) => String(o.value) === text);
      return opt ? { value: opt.value } : { error: 'Pick one of the listed values.' };
    }
    case 'bool':
      return { value: text === 'true' };
    case 'number': {
      const n = Number(text);
      return text.trim() !== '' && Number.isFinite(n) ? { value: n } : { error: 'Enter a number.' };
    }
    case 'text':
      return { value: text };
    case 'lines':
      return { value: text.split('\n').map((l) => l.trim()).filter(Boolean) };
    case 'json':
      try {
        return { value: JSON.parse(text) as unknown };
      } catch {
        return { error: 'Enter valid JSON (e.g. true, 42, ["a","b"]).' };
      }
  }
}

function ValueEditor({ row, onCancel, onNext }: { row: ConfigRow; onCancel: () => void; onNext: (c: Change, targets: string[]) => void }) {
  const instances = useInstances();
  const current = Object.values(row.values).filter((v) => v !== undefined);
  const sample = current.at(0) ?? row.default;
  const kind = kindOf(row, sample);
  // Start from the value every instance has, or else the first one.
  const [text, setText] = useState(toText(kind, sample));
  // Instances where an environment variable sets the value can't be changed:
  // leave them out unless every instance is locked.
  const open = instances.map((i) => i.name).filter((n) => !row.envLocked.includes(n));
  const targets = useTargets({ preset: open.length ? open : undefined });
  const [err, setErr] = useState('');
  const next = () => {
    const parsed = parseValue(kind, text, row.options);
    if ('error' in parsed) {
      setErr(parsed.error);
      return;
    }
    onNext({ path: row.path, value: parsed.value }, targets.names);
  };
  const chosen = row.options?.find((o) => String(o.value) === text);
  const inputId = useId();
  return (
    <>
      {row.description && <p className="muted small pre">{row.description}</p>}
      <table className="compact">
        <tbody>
          {instances.map((i) => (
            <tr key={i.name}>
              <td>{i.name}</td>
              <td className="mono">
                {show(row.values[i.name])}
                {row.envLocked.includes(i.name) && (
                  <span className="tag" title="Set by an environment variable (FTLCONF_…); it can't be changed here">
                    env
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <label htmlFor={inputId}>
        <span>
          New value {row.type ? <span className="muted">({row.type})</span> : null}
        </span>
      {kind === 'enum' && (
        <select id={inputId} value={text} onChange={(e) => { setText(e.target.value); }}>
          {!chosen && <option value={text}>{text || '—'}</option>}
          {row.options?.map((o) => (
            <option key={String(o.value)} value={String(o.value)}>
              {String(o.value)}
            </option>
          ))}
        </select>
      )}
      {kind === 'bool' && (
        <select id={inputId} value={text} onChange={(e) => { setText(e.target.value); }}>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      )}
      {kind === 'number' && (
        <input
          id={inputId}
          type="number"
          className="mono"
          step={row.type?.includes('integer') ? 1 : 'any'}
          min={row.type?.startsWith('unsigned') ? 0 : undefined}
          value={text}
          onChange={(e) => { setText(e.target.value); }}
        />
      )}
      {kind === 'text' && <input id={inputId} className="mono" value={text} onChange={(e) => { setText(e.target.value); }} />}
      {(kind === 'lines' || kind === 'json') && (
        <textarea id={inputId} className="mono" rows={kind === 'lines' ? 5 : 4} value={text} onChange={(e) => { setText(e.target.value); }} />
      )}
      {kind === 'lines' && <span className="small">One entry per line.</span>}
      </label>
      {chosen?.description && <p className="muted small">{chosen.description}</p>}
      {row.allowed && <p className="muted small pre">Allowed: {row.allowed}</p>}
      {row.envLocked.length > 0 && row.envLocked.length >= instances.length && (
        <div className="note">Every instance sets this with an environment variable (FTLCONF_…), so it can&apos;t be changed here.</div>
      )}
      {row.default !== undefined && (
        <div className="row gap">
          <span className="muted small">Pi-hole default: <span className="mono">{show(row.default)}</span></span>
          {text !== toText(kind, row.default) && (
            <button type="button" className="small" onClick={() => { setText(toText(kind, row.default)); setErr(''); }}>
              Use default
            </button>
          )}
        </div>
      )}
      {err && <div className="error-box">{err}</div>}
      <TargetPicker targets={targets} />
      <div className="row gap end">
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="button" className="primary" onClick={next} disabled={targets.names.length === 0}>
          Preview
        </button>
      </div>
    </>
  );
}

function ApplyPreview({
  changes,
  targets,
  onClose,
  onDone,
}: {
  changes: Change[];
  targets: string[];
  onClose: () => void;
  onDone: (r: Results) => Promise<void>;
}) {
  const [plan, setPlan] = useState<Plan | null>(null);
  // "Use this" copies one instance's value.
  const from = changes.find((c) => c.fromInstance)?.fromInstance;
  const crossSite = useCrossSite()(targets, from);
  const { busy, error, run } = useBusy();

  useEffect(() => {
    void run(async () => {
      setPlan(await postJson<Plan>('/api/settings/preview', { changes, instances: targets, crossSite }));
    });
  }, [changes, targets, crossSite, run]);

  const total = plan ? Object.values(plan.perInstance).reduce((a, c) => a + c.length, 0) : 0;
  const restarts = plan ? Object.values(plan.perInstance).some((c) => c.some((x) => x.restartsDns)) : false;

  return (
    <Modal title="Review setting changes" onClose={onClose}>
      <div className="form">
        <strong>You&apos;re about to do this on {targets.length === 1 ? 'this Pi-hole' : 'these Pi-holes'}:</strong>
        <HostList hosts={targets} from={from} />
        {!plan && !error && <p className="muted">Calculating…</p>}
        {plan && (
          <>
            {plan.problems.length > 0 && (
              <div className="error-box">
                {plan.problems.map((p) => (
                  <div key={p}>{p}</div>
                ))}
              </div>
            )}
            <InstanceErrors errors={plan.errors} />
            {Object.entries(plan.perInstance).map(([inst, list]) => (
              <div key={inst}>
                <strong>{inst}</strong>
                {list.length === 0 ? (
                  <span className="muted"> — already matches</span>
                ) : (
                  <table className="compact">
                    <tbody>
                      {list.map((c) => (
                        <tr key={c.path}>
                          <td className="mono">{c.path}</td>
                          <td className="mono old">{show(c.from)}</td>
                          <td>→</td>
                          <td className="mono new">{show(c.to)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            ))}
            {restarts && (
              <div className="note">
                These changes restart the DNS resolver. Instances are updated one at a time; the next one starts only after
                the previous answers again. Consider downloading a Teleporter backup first (Tools &amp; backups).
              </div>
            )}
          </>
        )}
        <ErrorBox error={error} />
        <div className="row gap end">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="button"
            className="primary"
            disabled={busy || !plan || total === 0 || plan.problems.length > 0}
            onClick={() =>
              void run(() => postJson<Results>('/api/settings/apply', { changes, instances: targets, crossSite, expected: plan?.perInstance })).then((r) => r && onDone(r))
            }
          >
            {busy && plan ? 'Applying…' : `Apply ${total} change(s)`}
          </button>
        </div>
      </div>
    </Modal>
  );
}
