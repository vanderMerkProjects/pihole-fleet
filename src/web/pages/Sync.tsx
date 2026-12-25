import { type ReactNode, useCallback, useEffect, useId, useState } from 'react';
import { field, own } from '../../shared/safe.js';
import { settingsPartProblem } from '../../shared/sync.js';
import {
  RESOURCE_SETTINGS,
  SYNC_RESOURCES,
  type SyncJob,
  type SyncJobView,
  type SyncOverview,
  type SyncResource,
  type SyncRun,
  TELEPORTER_GRAVITY_TABLES,
} from '../../shared/types.js';
import { getJson, postJson } from '../api';
import { ErrorBox, InstancePicker, Modal, noneSelected, ScheduleEditor, type Selection, scheduleText, useBusy } from '../components';
import { useInstances, useNamedSelection } from '../instances';
import { latestOnly } from '../latest';
import { useConfirmChange } from '../targets';

type Draft = Omit<SyncJob, 'id'>;

const RESOURCE_LABELS: Record<SyncResource, string> = {
  groups: 'Groups',
  domains: 'Allow / deny domains',
  lists: 'Adlists',
  clients: 'Clients',
  dnsHosts: 'Local DNS records',
  dnsCnames: 'CNAME records',
};

const KEY_HINTS: Record<SyncResource, string> = {
  groups: 'group name, e.g. kids*',
  domains: 'type/kind/domain, e.g. deny/exact/*.ads.com',
  lists: 'type/address, e.g. block/https://*',
  clients: 'client, e.g. 192.168.1.*',
  dnsHosts: 'host name(s), e.g. *.lan',
  dnsCnames: 'alias, e.g. *.home.arpa',
};

const MODE_HELP: Record<Draft['mode'], string> = {
  'one-way': 'The targets mirror the source. Changes made on a target are overwritten.',
  'two-way':
    'Changes made on any instance spread to the others. Needs DATA_DIR (it remembers the last synced state).',
  teleporter:
    'Copies a full Teleporter archive from the source to the targets. Replaces the selected parts on the targets.',
};

function newDraft(firstInstance: string | undefined): Draft {
  return {
    name: 'New sync job',
    enabled: true,
    mode: 'one-way',
    source: firstInstance ?? null,
    instances: [],
    crossSite: false,
    schedule: { type: 'interval', minutes: 15 },
    resources: Object.fromEntries(
      SYNC_RESOURCES.map((r) => [r, { enabled: true, include: [], exclude: [] }])
    ) as unknown as Draft['resources'],
    deletions: 'propagate',
    conflict: 'newest',
    preference: [],
    deletionLimit: { maxFraction: 0.5 },
    settings: { enabled: false, source: null, include: [], exclude: [] },
    teleporter: {
      config: false,
      dhcpLeases: false,
      gravity: Object.fromEntries(TELEPORTER_GRAVITY_TABLES.map((t) => [t, true])) as unknown as Draft['teleporter']['gravity'],
    },
    gravity: 'on-adlist-change',
    requireAllReachable: true,
    backup: { beforeRun: 'auto', destinations: [] },
  };
}

const lines = (v: string) =>
  v
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

// A list typed as text (one item per line, or comma-separated). The text is
// kept as typed while editing, so a trailing newline or comma isn't removed
// before the next item is typed; the parsed list goes to onChange.
function ListText({
  label,
  value,
  onChange,
  multiline,
  className,
}: {
  label: ReactNode;
  value: string[];
  onChange: (v: string[]) => void;
  multiline?: boolean;
  className?: string;
}) {
  const id = useId();
  const sep = multiline ? '\n' : ', ';
  const [text, setText] = useState(() => value.join(sep));
  const [shown, setShown] = useState(value);
  // The list was changed from outside (another draft): show it.
  if (shown !== value) {
    setShown(value);
    if (JSON.stringify(lines(text)) !== JSON.stringify(value)) setText(value.join(sep));
  }
  const change = (t: string) => {
    setText(t);
    const parsed = lines(t);
    setShown(parsed);
    onChange(parsed);
  };
  return (
    <label htmlFor={id}>
      {label}
      {multiline ? (
        <textarea
          id={id}
          rows={2}
          className={className}
          value={text}
          onChange={(e) => {
            change(e.target.value);
          }}
        />
      ) : (
        <input
          id={id}
          className={className}
          value={text}
          onChange={(e) => {
            change(e.target.value);
          }}
        />
      )}
    </label>
  );
}

function when(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

const STATUS_CLASS: Record<SyncRun['status'], string> = {
  ok: 'same',
  'no-changes': 'same',
  partial: 'differs',
  skipped: 'differs',
  aborted: 'missing',
  failed: 'missing',
};

export function Sync() {
  const instances = useInstances();
  const named = useNamedSelection();
  const confirm = useConfirmChange();
  const [overview, setOverview] = useState<SyncOverview | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; draft: Draft } | null>(null);
  const [dryRun, setDryRun] = useState<SyncRun | null>(null);
  const [history, setHistory] = useState<{ job: SyncJobView; runs: SyncRun[] } | null>(null);
  const { busy, error, run } = useBusy();

  // Only the newest load's answer is shown, so a refresh pending before a
  // write can't overwrite the reload after it.
  const [startLoad] = useState(latestOnly);
  const load = useCallback(async () => {
    const latest = startLoad();
    const o = await getJson<SyncOverview>('/api/sync');
    if (latest()) setOverview(o);
  }, [startLoad]);

  useEffect(() => {
    void run(load);
  }, [load, run]);

  // Poll quickly while a job runs, slowly otherwise.
  const anyRunning = overview?.jobs.some((j) => j.running) ?? false;
  useEffect(() => {
    const t = setInterval(
      () => {
        void load().catch(() => undefined);
      },
      anyRunning ? 2000 : 30_000
    );
    return () => {
      clearInterval(t);
    };
  }, [anyRunning, load]);

  const start = async (job: SyncJobView, dry: boolean) => {
    if (dry) {
      const r = await run(() => postJson<SyncRun>(`/api/sync/jobs/${job.id}/run`, { dryRun: true }));
      if (r) setDryRun(r);
    } else {
      const from = job.mode === 'two-way' ? undefined : (job.source ?? undefined);
      const target = await confirm({
        title: `Run the sync job "${job.name}"`,
        hosts: job.changes,
        from,
        detail:
          from && job.changes.includes(from) ? (
            <>
              This also changes <b>{from}</b> itself: {job.gravity === 'always' ? 'its gravity is updated' : 'it gets the settings of another Pi-hole'}.
            </>
          ) : undefined,
        action: 'Run now',
      });
      if (!target) return;
      await run(() => postJson(`/api/sync/jobs/${job.id}/run`, { dryRun: false, revision: job.revision }));
      await load();
    }
  };

  const remove = async (job: SyncJobView) => {
    if (!window.confirm(`Delete the sync job "${job.name}"?`)) return;
    await run(() => postJson(`/api/sync/jobs/${job.id}/delete`, {}));
    await load();
  };

  const showHistory = async (job: SyncJobView) => {
    const runs = await run(() => getJson<SyncRun[]>(`/api/sync/runs?job=${encodeURIComponent(job.id)}`));
    if (runs) setHistory({ job, runs });
  };

  return (
    <>
      <header className="page-head">
        <h1>Sync jobs</h1>
        <div className="row gap">
          <button
            type="button"
            className="primary"
            disabled={!overview?.persistence}
            title={overview?.persistence ? undefined : 'Set DATA_DIR to create jobs here'}
            onClick={() => {
              setEditing({ id: null, draft: newDraft(instances.at(0)?.name) });
            }}
          >
            New job
          </button>
          <button type="button" onClick={() => void run(load)} disabled={busy}>
            Refresh
          </button>
        </div>
      </header>
      <ErrorBox error={error} />
      {overview?.persistenceError && <div className="note">{overview.persistenceError}</div>}
      {overview && overview.configErrors.length > 0 && (
        <div className="error-box">
          Problems with sync jobs:
          <ul>
            {overview.configErrors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      )}
      {overview?.jobs.length === 0 && (
        <div className="card muted">
          No sync jobs yet. A job keeps lists, DNS records and settings in step across instances — one-way from a
          source, two-way, or as a full Teleporter copy — on a schedule or when you click Run.
        </div>
      )}

      <section className="cards jobs">
        {overview?.jobs.map((job) => (
          <div key={job.id} className={`card job ${job.enabled ? '' : 'disabled'}`}>
            <div className="row between">
              <strong>{job.name}</strong>
              <span className="tag">{job.mode}</span>
            </div>
            <dl>
              <dt>Instances</dt>
              <dd>
                {job.source && job.mode !== 'two-way' ? `${job.source} → ` : ''}
                {job.instances.length || named
                  ? job.participants.filter((n) => job.mode === 'two-way' || n !== job.source).join(', ') || 'none'
                  : job.mode === 'two-way'
                    ? 'all instances'
                    : 'all others'}
              </dd>
              <dt>Schedule</dt>
              <dd>
                {job.enabled ? scheduleText(job.schedule) : 'Disabled'}
                {job.nextRun && <div className="tiny muted">next {when(job.nextRun)}</div>}
              </dd>
              <dt>Last run</dt>
              <dd>
                {job.running ? (
                  <span className="badge differs">running…</span>
                ) : job.lastRun ? (
                  <>
                    <span className={`badge ${STATUS_CLASS[job.lastRun.status]}`}>{job.lastRun.status}</span>{' '}
                    <span className="tiny muted">{when(job.lastRun.finishedAt)}</span>
                    {job.lastRun.message && <div className="tiny">{job.lastRun.message}</div>}
                  </>
                ) : (
                  'never'
                )}
              </dd>
            </dl>
            {job.managedBy === 'config' && <p className="tiny muted">Defined in the config file.</p>}
            {job.problems.length > 0 && (
              <div className="warn-text small">
                Not scheduled until fixed: {job.problems.join('; ')}.
              </div>
            )}
            <div className="row gap wrap top-gap">
              <button
                type="button"
                className="primary"
                disabled={job.running || busy || job.problems.length > 0}
                onClick={() => void start(job, false)}
              >
                Run now
              </button>
              <button type="button" disabled={job.running || busy || job.problems.length > 0} onClick={() => void start(job, true)}>
                Dry run
              </button>
              <button type="button" onClick={() => void showHistory(job)}>
                History
              </button>
              {job.managedBy === 'ui' && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const { id, managedBy: _m, running: _r, nextRun: _n, lastRun: _l, problems: _p, ...draft } = job;
                      setEditing({ id, draft });
                    }}
                  >
                    Edit
                  </button>
                  <button type="button" className="danger" onClick={() => void remove(job)}>
                    Delete
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
      </section>

      {editing && (
        <JobEditor
          initial={editing.draft}
          participants={overview?.jobs.find((j) => j.id === editing.id)?.participants ?? []}
          id={editing.id}
          onClose={() => {
            setEditing(null);
          }}
          onSaved={async () => {
            setEditing(null);
            await load();
          }}
        />
      )}
      {dryRun && (
        <Modal
          title={`Dry run: ${dryRun.jobName}`}
          onClose={() => {
            setDryRun(null);
          }}
        >
          <RunDetails run={dryRun} />
        </Modal>
      )}
      {history && (
        <Modal
          title={`History: ${history.job.name}`}
          onClose={() => {
            setHistory(null);
          }}
        >
          {history.runs.length === 0 && <p className="muted">No runs yet.</p>}
          {history.runs.map((r) => (
            <details key={r.id} className="run">
              <summary>
                <span className={`badge ${STATUS_CLASS[r.status]}`}>{r.status}</span> {when(r.startedAt)}{' '}
                <span className="muted small">
                  {r.dryRun ? 'dry run' : r.trigger}
                  {r.message ? ` — ${r.message}` : ''}
                </span>
              </summary>
              <RunDetails run={r} />
            </details>
          ))}
        </Modal>
      )}
    </>
  );
}

function RunDetails({ run }: { run: SyncRun }) {
  return (
    <div className="form">
      {run.message && <p>{run.message}</p>}
      {run.resources.length > 0 && (
        <table className="compact">
          <thead>
            <tr>
              <th>What</th>
              <th className="num">Add / update</th>
              <th className="num">Delete</th>
              <th className="num">Conflicts</th>
            </tr>
          </thead>
          <tbody>
            {run.resources.map((r) => (
              <tr key={r.resource} title={r.samples.join('\n')}>
                <td>{r.resource === 'settings' ? 'Settings' : RESOURCE_LABELS[r.resource]}</td>
                <td className="num">{r.upserts}</td>
                <td className={`num ${r.deletes ? 'warn-text' : ''}`}>{r.deletes}</td>
                <td className="num">{r.conflicts}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {run.resources.some((r) => r.samples.length > 0) && (
        <ul className="keylist mono small">
          {run.resources.flatMap((r) => r.samples.map((s) => <li key={`${r.resource}:${s}`}>{s}</li>))}
        </ul>
      )}
      {run.backups && run.backups.length > 0 && (
        <p className="small">
          Backed up first:{' '}
          {run.backups
            .map((b) => (b.ok ? `${b.instance} → ${b.destination ?? ''}` : `${b.instance}: ${b.error ?? 'failed'}`))
            .join('; ')}
        </p>
      )}
      {run.gravity.length > 0 && <p className="small">Gravity updated on {run.gravity.join(', ')}.</p>}
      {run.errors.length > 0 && (
        <div className="error-box">
          {run.errors.map((e, i) => (
            <div key={`${e.instance ?? ''}-${e.resource ?? ''}-${String(i)}`}>
              {e.instance && <b>{e.instance}</b>} {e.resource && <span className="tag">{e.resource}</span>} {e.error}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function JobEditor({
  initial,
  participants,
  id,
  onClose,
  onSaved,
}: {
  initial: Draft;
  // What an empty instance list of the stored job stands for now.
  participants: string[];
  id: string | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const instances = useInstances();
  const named = useNamedSelection();
  const [d, setD] = useState<Draft>(initial);
  // In a job, `instances: []` means "all"; the picker distinguishes "all"
  // (null) from "none" ([]), and "none" can't be saved.
  const [targets, setTargets] = useState<Selection>(
    initial.instances.length ? initial.instances : named ? participants : null
  );
  const [chose, setChose] = useState(false);
  const { busy, error, run } = useBusy();
  const uid = useId();
  const set = (patch: Partial<Draft>) => {
    setD((prev) => ({ ...prev, ...patch }));
  };
  const setResource = (r: SyncResource, patch: Partial<Draft['resources'][SyncResource]>) => {
    setD((prev) => ({
      ...prev,
      resources: { ...prev.resources, [r]: { ...(own(prev.resources, r) ?? { enabled: false, include: [], exclude: [] }), ...patch } },
    }));
  };

  const save = async () => {
    const everyone = instances.map((i) => i.name).filter((n) => d.mode === 'two-way' || n !== d.source);
    // A stored job for "all" stays one while nothing that decides what it
    // stands for is changed.
    const same = id !== null && !chose && initial.instances.length === 0 && d.mode === initial.mode && d.source === initial.source;
    const body = { ...d, instances: same ? [] : (targets ?? (named ? everyone : [])) };
    const saved = await run(() => postJson(id ? `/api/sync/jobs/${id}` : '/api/sync/jobs', body));
    if (saved) await onSaved();
  };

  const needsSource = d.mode !== 'two-way';
  // The form doesn't show the source of a two-way job, so settings need their own.
  const incomplete = settingsPartProblem(needsSource ? d : { ...d, source: null });
  const ignored = RESOURCE_SETTINGS.filter(({ path }) =>
    d.settings.include.some((p) => p.trim() === path || p.trim().startsWith(`${path}.`))
  );

  return (
    <Modal title={id ? 'Edit sync job' : 'New sync job'} onClose={onClose}>
      <div className="form">
        <label>
          Name
          <input
            value={d.name}
            onChange={(e) => {
              set({ name: e.target.value });
            }}
          />
        </label>
        <label className="inline">
          <input
            type="checkbox"
            checked={d.enabled}
            onChange={(e) => {
              set({ enabled: e.target.checked });
            }}
          />{' '}
          Enabled (runs on its schedule)
        </label>

        <fieldset className="group">
          <legend>What kind of sync</legend>
          <label>
            Mode
            <select
              value={d.mode}
              onChange={(e) => {
                set({ mode: e.target.value as Draft['mode'] });
              }}
            >
              <option value="one-way">One-way (source → targets)</option>
              <option value="two-way">Two-way (all instances converge)</option>
              <option value="teleporter">Teleporter copy (full archive)</option>
            </select>
          </label>
          <p className="muted small">{MODE_HELP[d.mode]}</p>
          {needsSource && (
            <label>
              Source
              <select
                value={d.source ?? ''}
                onChange={(e) => {
                  set({ source: e.target.value || null });
                }}
              >
                {instances.map((i) => (
                  <option key={i.name}>{i.name}</option>
                ))}
              </select>
            </label>
          )}
          <InstancePicker
            value={targets}
            onChange={(v) => { setTargets(v); setChose(true); }}
            label={d.mode === 'two-way' ? 'Participants' : 'Targets'}
            exclude={needsSource ? (d.source ?? undefined) : undefined}
          />
          {(named || d.crossSite) && (
            <label className="inline">
              <input type="checkbox" checked={d.crossSite} onChange={(e) => { set({ crossSite: e.target.checked }); }} /> Allow
              copying between sites
            </label>
          )}
        </fieldset>

        <fieldset className="group">
          <legend>When</legend>
          <ScheduleEditor
            value={d.schedule}
            minMinutes={1}
            onChange={(schedule) => {
              set({ schedule });
            }}
          />
        </fieldset>

        {d.mode !== 'teleporter' && (
          <fieldset className="group">
            <legend>What to sync</legend>
            {SYNC_RESOURCES.map((r) => {
              const f = own(d.resources, r) ?? { enabled: false, include: [], exclude: [] };
              return (
                <ResourceRow
                  key={r}
                  resource={r}
                  filter={f}
                  onChange={(patch) => { setResource(r, patch); }}
                />
              );
            })}
            <label>
              Deletions
              <select
                value={d.deletions}
                onChange={(e) => {
                  set({ deletions: e.target.value as Draft['deletions'] });
                }}
              >
                <option value="propagate">Pass deletions on</option>
                <option value="never">Never delete (only add and update)</option>
              </select>
            </label>
            {d.mode === 'two-way' && (
              <div className="row gap wrap">
                <label>
                  When two instances changed the same entry
                  <select
                    value={d.conflict}
                    onChange={(e) => {
                      set({ conflict: e.target.value as Draft['conflict'] });
                    }}
                  >
                    <option value="newest">Newest change wins</option>
                    <option value="prefer">Preferred instance wins</option>
                  </select>
                </label>
                <ListText
                    label="Preference order (comma-separated; default: instance order)"
                    value={d.preference}
                    onChange={(v) => {
                      set({ preference: v });
                    }}
                  />
              </div>
            )}
          </fieldset>
        )}

        {d.mode !== 'teleporter' && (
          <fieldset className="group">
            <legend>Settings</legend>
            <label className="inline">
              <input
                type="checkbox"
                checked={d.settings.enabled}
                onChange={(e) => {
                  set({ settings: { ...d.settings, enabled: e.target.checked } });
                }}
              />{' '}
              Also copy settings (always one-way; passwords and env-locked settings are never written)
            </label>
            {d.settings.enabled && (
              <>
                <label>
                  Settings source{d.mode === 'one-way' ? ' (default: the job source)' : ''}
                  <select
                    value={d.settings.source ?? ''}
                    onChange={(e) => {
                      set({ settings: { ...d.settings, source: e.target.value || null } });
                    }}
                  >
                    <option value="">{d.mode === 'one-way' ? 'Job source' : 'Choose…'}</option>
                    {instances.map((i) => (
                      <option key={i.name}>{i.name}</option>
                    ))}
                  </select>
                </label>
                <div className="filters">
                  <ListText
                      label="Include settings"
                      multiline
                      className="mono"
                      value={d.settings.include}
                      onChange={(v) => {
                        set({ settings: { ...d.settings, include: v } });
                      }}
                    />
                  <ListText
                      label="Exclude settings"
                      multiline
                      className="mono"
                      value={d.settings.exclude}
                      onChange={(v) => {
                        set({ settings: { ...d.settings, exclude: v } });
                      }}
                    />
                </div>
                {incomplete && <p className="field-error">{incomplete.message}</p>}
                {ignored.length > 0 && (
                  <div className="note small">
                    {ignored.map(({ path, resource }) => (
                      <div key={path}>
                        <code>{path}</code> does nothing here: <b>{field(RESOURCE_LABELS, resource)}</b> under What to sync copies it
                        {own(d.resources, resource)?.enabled ? ', and that is on.' : ', and that is off. '}
                        {!own(d.resources, resource)?.enabled && (
                          <button type="button" className="link" onClick={() => { setResource(resource, { enabled: true }); }}>
                            Turn it on
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                <p className="muted small">
                  One per line, e.g. <code>dns.upstreams</code> or <code>dns.*</code>. Only settings matching Include are
                  copied. Instance-specific settings from the settings-diff ignore list are always skipped.
                </p>
              </>
            )}
          </fieldset>
        )}

        {d.mode === 'teleporter' && (
          <fieldset className="group">
            <legend>What to import</legend>
            <label className="inline">
              <input
                type="checkbox"
                checked={d.teleporter.config}
                onChange={(e) => {
                  set({ teleporter: { ...d.teleporter, config: e.target.checked } });
                }}
              />{' '}
              Configuration (pihole.toml)
            </label>
            {d.teleporter.config && (
              <div className="note small">
                Importing the configuration copies everything, including the web password, network settings and
                host-specific values, and can lock this app out of the target. Prefer one-way sync with settings for
                selected keys.
              </div>
            )}
            <label className="inline">
              <input
                type="checkbox"
                checked={d.teleporter.dhcpLeases}
                onChange={(e) => {
                  set({ teleporter: { ...d.teleporter, dhcpLeases: e.target.checked } });
                }}
              />{' '}
              DHCP leases
            </label>
            <div className="row gap wrap">
              {TELEPORTER_GRAVITY_TABLES.map((t) => (
                <label key={t} className="inline">
                  <input
                    type="checkbox"
                    checked={own(d.teleporter.gravity, t) ?? false}
                    onChange={(e) => {
                      set({ teleporter: { ...d.teleporter, gravity: { ...d.teleporter.gravity, [t]: e.target.checked } } });
                    }}
                  />{' '}
                  {t}
                </label>
              ))}
            </div>
          </fieldset>
        )}

        <fieldset className="group">
          <legend>Safety and follow-up</legend>
          <label>
            Back up the instances a run changes, before it changes them
            <select
              value={d.backup.beforeRun}
              onChange={(e) => {
                set({ backup: { ...d.backup, beforeRun: e.target.value as Draft['backup']['beforeRun'] } });
              }}
            >
              <option value="auto">Automatic (when backups are configured; skip instances that can&apos;t export)</option>
              <option value="always">Always (stop the run if a backup can&apos;t be stored)</option>
              <option value="never">Never</option>
            </select>
          </label>
          {d.backup.beforeRun !== 'never' && (
            <ListText
                label="Backup destinations (comma-separated ids; empty = all)"
                value={d.backup.destinations}
                onChange={(v) => {
                  set({ backup: { ...d.backup, destinations: v } });
                }}
              />
          )}
          <div className="row gap wrap">
            <label htmlFor={`${uid}-max`}>Stop if more than</label>
            <input
              id={`${uid}-max`}
              type="number"
              min={0}
              placeholder="∞"
              value={d.deletionLimit.maxCount ?? ''}
              onChange={(e) => {
                set({ deletionLimit: { ...d.deletionLimit, maxCount: e.target.value === '' ? undefined : Number(e.target.value) } });
              }}
            />
            <label htmlFor={`${uid}-frac`}>deletions, or more than</label>
            <input
              id={`${uid}-frac`}
              type="number"
              min={0}
              max={100}
              placeholder="∞"
              value={d.deletionLimit.maxFraction === undefined ? '' : Math.round(d.deletionLimit.maxFraction * 100)}
              onChange={(e) => {
                set({
                  deletionLimit: {
                    ...d.deletionLimit,
                    maxFraction: e.target.value === '' ? undefined : Number(e.target.value) / 100,
                  },
                });
              }}
            />
            <span>% of an instance&apos;s entries</span>
          </div>
          <label className="inline">
            <input
              type="checkbox"
              checked={d.deletionLimit.allowWipe ?? false}
              onChange={(e) => {
                set({ deletionLimit: { ...d.deletionLimit, allowWipe: e.target.checked } });
              }}
            />{' '}
            Allow a run to remove every entry of a kind from an instance (normally a sign of an empty source)
          </label>
          {d.mode === 'two-way' && (
            <div className="row gap wrap">
              <label htmlFor={`${uid}-reset`}>Treat an instance as reset when it kept</label>
              <input
                id={`${uid}-reset`}
                type="number"
                min={0}
                max={100}
                value={Math.round((d.deletionLimit.resetBelow ?? 0.2) * 100)}
                onChange={(e) => {
                  set({ deletionLimit: { ...d.deletionLimit, resetBelow: Number(e.target.value) / 100 } });
                }}
              />
              <span className="small">% or less of the last synced entries (0 = off)</span>
            </div>
          )}
          <label>
            Update gravity afterwards
            <select
              value={d.gravity}
              onChange={(e) => {
                set({ gravity: e.target.value as Draft['gravity'] });
              }}
            >
              <option value="on-adlist-change">When adlists changed</option>
              <option value="always">Always</option>
              <option value="never">Never</option>
            </select>
          </label>
          <label className="inline">
            <input
              type="checkbox"
              checked={d.requireAllReachable}
              onChange={(e) => {
                set({ requireAllReachable: e.target.checked });
              }}
            />{' '}
            Skip the run if any instance is unreachable (otherwise sync the reachable ones)
          </label>
        </fieldset>

        <ErrorBox error={error} />
        {incomplete && <p className="field-error">Settings: {incomplete.message}</p>}
        <div className="row gap end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="primary" disabled={busy || noneSelected(targets) || incomplete !== null} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// One kind of entry: whether it is synced, and a button that opens its filters.
function ResourceRow({
  resource,
  filter,
  onChange,
}: {
  resource: SyncResource;
  filter: Draft['resources'][SyncResource];
  onChange: (patch: Partial<Draft['resources'][SyncResource]>) => void;
}) {
  const count = filter.include.length + filter.exclude.length;
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <div className="resource">
      <div className="row between">
        <label className="inline">
          <input type="checkbox" checked={filter.enabled} onChange={(e) => { onChange({ enabled: e.target.checked }); }} />{' '}
          {field(RESOURCE_LABELS, resource)}
        </label>
        <button type="button" className="small" aria-expanded={open} aria-controls={panel} onClick={() => { setOpen(!open); }}>
          {open ? '▾' : '▸'} {count > 0 ? `Filters (${String(count)})` : 'Filters'}
        </button>
      </div>
      {open && (
        <div id={panel}>
          <div className="filters">
            <ListText label="Include" multiline className="mono" value={filter.include} onChange={(include) => { onChange({ include }); }} />
            <ListText label="Exclude" multiline className="mono" value={filter.exclude} onChange={(exclude) => { onChange({ exclude }); }} />
          </div>
          <p className="muted small">
            One pattern per line (<code>*</code>, <code>?</code>), matched with the {field(KEY_HINTS, resource)}. Leave Include empty for all.
          </p>
        </div>
      )}
    </div>
  );
}
