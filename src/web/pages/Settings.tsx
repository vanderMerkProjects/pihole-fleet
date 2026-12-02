import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ConfigRow, InstanceResult, SettingsDiff } from '../../shared/types.js';
import { getJson, postJson, type Results } from '../api';
import { ErrorBox, InstanceErrors, InstancePicker, Modal, noneSelected, requestInstances, ResultsPanel, type Selection, useBusy } from '../components';
import { useInstances } from '../instances';
import { latestOnly } from '../latest';

interface Change {
  path: string;
  value?: unknown;
  fromInstance?: string;
}

interface Plan {
  perInstance: Record<string, { path: string; from: unknown; to: unknown; restartsDns: boolean }[]>;
  errors: Record<string, string>;
  problems: string[];
}

const show = (v: unknown) => (v === undefined ? '—' : typeof v === 'string' ? v || '""' : JSON.stringify(v));

export function Settings() {
  const instances = useInstances();
  const [diff, setDiff] = useState<SettingsDiff | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState<{ changes: Change[]; targets: Selection } | null>(null);
  const [editing, setEditing] = useState<ConfigRow | null>(null);
  const [results, setResults] = useState<InstanceResult[] | null>(null);
  const { busy, error, run } = useBusy();

  // Only the newest load's answer is shown (see Entries).
  const [startLoad] = useState(latestOnly);
  const load = useCallback(async () => {
    const latest = startLoad();
    const d = await getJson<SettingsDiff>('/api/settings');
    if (latest()) setDiff(d);
  }, [startLoad]);
  useEffect(() => {
    void run(load);
  }, [load, run]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (diff?.rows ?? []).filter(
      (r) => (showAll || r.differs) && (showIgnored || !r.ignored) && (!q || r.path.toLowerCase().includes(q))
    );
  }, [diff, showAll, showIgnored, search]);

  const byTopic = useMemo(() => {
    const m = new Map<string, ConfigRow[]>();
    for (const r of rows) m.set(r.topic, [...(m.get(r.topic) ?? []), r]);
    return [...m.entries()];
  }, [rows]);

  const differing = diff?.rows.filter((r) => r.differs && !r.ignored).length ?? 0;

  return (
    <>
      <header className="page-head">
        <h1>Settings diff</h1>
        <button type="button" onClick={() => void run(load)} disabled={busy}>
          Refresh
        </button>
      </header>
      <ErrorBox error={error} />
      {diff && <InstanceErrors errors={diff.errors} />}
      {results && <ResultsPanel title="Apply settings" results={results} onClose={() => { setResults(null); }} />}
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
      {diff && rows.length === 0 && (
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
                            onClick={() => { setPending({
                                changes: [{ path: r.path, fromInstance: i.name }],
                                targets: instances.map((x) => x.name).filter((n) => n !== i.name),
                              }); }
                            }
                          >
                            Use this
                          </button>
                        )}
                      </td>
                    ))}
                    <td className="actions">
                      {!r.secret && (
                        <button type="button" className="small" onClick={() => { setEditing(r); }}>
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
      {editing && (
        <SetValue
          row={editing}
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
            setPending(null);
            setResults(r.results);
            // A failed reload shows its error; Apply itself is done.
            await run(load);
          }}
        />
      )}
    </>
  );
}

function SetValue({ row, onClose, onNext }: { row: ConfigRow; onClose: () => void; onNext: (c: Change, targets: Selection) => void }) {
  const first = Object.values(row.values).find((v) => v !== undefined);
  const isString = typeof first === 'string';
  const [text, setText] = useState(isString ? String(first) : JSON.stringify(first, null, 1));
  const [targets, setTargets] = useState<Selection>(null);
  const [err, setErr] = useState('');
  const next = () => {
    let value: unknown = text;
    if (!isString) {
      try {
        value = JSON.parse(text);
      } catch {
        setErr('Enter valid JSON (e.g. true, 42, ["a","b"]).');
        return;
      }
    }
    onNext({ path: row.path, value }, targets);
  };
  return (
    <Modal title={`Set ${row.path}`} onClose={onClose}>
      <div className="form">
        {row.description && <p className="muted small pre">{row.description}</p>}
        <label>
          Value {row.type ? <span className="muted">({row.type})</span> : null}
          <textarea className="mono" rows={isString ? 2 : 4} value={text} onChange={(e) => { setText(e.target.value); }} />
        </label>
        {err && <div className="error-box">{err}</div>}
        <InstancePicker value={targets} onChange={setTargets} />
        <div className="row gap end">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="button" className="primary" onClick={next} disabled={noneSelected(targets)}>
            Preview
          </button>
        </div>
      </div>
    </Modal>
  );
}

function ApplyPreview({
  changes,
  targets,
  onClose,
  onDone,
}: {
  changes: Change[];
  targets: Selection;
  onClose: () => void;
  onDone: (r: Results) => Promise<void>;
}) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const { busy, error, run } = useBusy();

  useEffect(() => {
    void run(async () => {
      setPlan(await postJson<Plan>('/api/settings/preview', { changes, instances: requestInstances(targets) }));
    });
  }, [changes, targets, run]);

  const total = plan ? Object.values(plan.perInstance).reduce((a, c) => a + c.length, 0) : 0;
  const restarts = plan ? Object.values(plan.perInstance).some((c) => c.some((x) => x.restartsDns)) : false;

  return (
    <Modal title="Review setting changes" onClose={onClose}>
      <div className="form">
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
              void run(() => postJson<Results>('/api/settings/apply', { changes, instances: requestInstances(targets), expected: plan?.perInstance })).then((r) => r && onDone(r))
            }
          >
            {busy && plan ? 'Applying…' : `Apply ${total} change(s)`}
          </button>
        </div>
      </div>
    </Modal>
  );
}
