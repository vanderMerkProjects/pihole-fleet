import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { own } from '../../shared/safe.js';
import {
  type BackupItem,
  type BackupRun,
  type BackupsOverview,
  type InstanceResult,
  TELEPORTER_GRAVITY_TABLES,
} from '../../shared/types.js';
import { getJson, postJson } from '../api';
import {
  ErrorBox,
  Modal,
  ResultsPanel,
  scheduleText,
  useBusy,
} from '../components';
import { useInstances } from '../instances';
import { latestOnly } from '../latest';
import { TargetPicker, useConfirmChange, useTargets } from '../targets';

function size(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// `managed`: settings can be changed in the app (Backup settings page).
export function Backups({ managed }: { managed: boolean }) {
  const instances = useInstances();
  const [overview, setOverview] = useState<BackupsOverview | null>(null);
  const [filter, setFilter] = useState('');
  const [lastRun, setLastRun] = useState<BackupRun | null>(null);
  const [restoring, setRestoring] = useState<BackupItem | null>(null);
  const [restoreResults, setRestoreResults] = useState<InstanceResult[] | null>(null);
  const targets = useTargets();
  const [dests, setDests] = useState<string[] | null>(null);
  const { busy, error, run } = useBusy();

  // Only the newest load's answer is shown, so a refresh pending before a
  // write can't overwrite the reload after it.
  const [startLoad] = useState(latestOnly);
  const load = useCallback(async () => {
    const latest = startLoad();
    const o = await getJson<BackupsOverview>('/api/backups');
    if (latest()) setOverview(o);
  }, [startLoad]);
  useEffect(() => {
    void run(load);
  }, [load, run]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    // Backups of an instance that is no longer here have no site: always shown.
    const names = new Set(instances.map((i) => i.name));
    return (overview?.backups ?? []).filter(
      (b) => (b.instance === null || names.has(b.instance)) && (!q || [b.instance ?? b.instanceSlug, b.reason, b.destination].some((v) => v.toLowerCase().includes(q)))
    );
  }, [overview, instances, filter]);

  const backupNow = async () => {
    const r = await run(() =>
      postJson<BackupRun>('/api/backups/run', { instances: targets.names, destinations: dests ?? undefined })
    );
    if (r) {
      setLastRun(r);
      await run(load);
    }
  };

  const remove = async (b: BackupItem) => {
    if (!window.confirm(`Delete the backup ${b.name} from ${b.destination}? This can't be undone.`)) return;
    await run(() => postJson('/api/backups/delete', { destination: b.destination, name: b.name }));
    await run(load);
  };

  const noDestinations = overview !== null && overview.destinations.length === 0;

  return (
    <>
      <header className="page-head">
        <h1>Backups</h1>
        <div className="row gap">
          {managed && (
            <Link className="button" to="/backup-settings">
              Backup settings
            </Link>
          )}
          <button type="button" onClick={() => void run(load)} disabled={busy}>
            Refresh
          </button>
        </div>
      </header>
      <ErrorBox error={error} />
      {overview && overview.configErrors.length > 0 && (
        <div className="error-box">
          {overview.configErrors.map((e) => (
            <div key={e}>{e}</div>
          ))}
        </div>
      )}
      <div className="note small">
        Backups are Pi-hole Teleporter archives. They contain the Pi-hole password hash, so keep them somewhere private.{' '}
        {overview?.encryption
          ? 'New backups are encrypted with your backup passphrase.'
          : 'Set BACKUP_PASSPHRASE to encrypt new backups.'}
      </div>

      {noDestinations && (
        <div className="card muted">
          No backup destinations are configured.{' '}
          {managed ? (
            <>
              Add one on the <Link to="/backup-settings">Backup settings</Link> page, or set
            </>
          ) : (
            'Set'
          )}{' '}
          <code>BACKUP_DIR</code>, <code>BACKUP_S3_*</code> or <code>BACKUP_WEBDAV_*</code>, or define{' '}
          <code>backups.destinations</code> in the config file.
        </div>
      )}

      {overview && !noDestinations && (
        <section className="cards">
          <div className="card">
            <strong>Destinations</strong>
            <ul className="plain">
              {overview.destinations.map((d) => (
                <li key={d.id}>
                  <span className="tag">{d.type}</span> <b>{d.id}</b> <span className="muted small">{d.target}</span>
                  {own(overview.listErrors, d.id) && <div className="warn-text small">{own(overview.listErrors, d.id)}</div>}
                </li>
              ))}
            </ul>
            <dl>
              <dt>Schedule</dt>
              <dd>
                {scheduleText(overview.schedule, 'No schedule (on demand and before sync runs)')}
                {overview.nextRun && <div className="tiny muted">next {new Date(overview.nextRun).toLocaleString()}</div>}
              </dd>
              <dt>Keeping</dt>
              <dd>
                {overview.retention.keepLast} per instance{overview.retention.keepDays ? `, at most ${String(overview.retention.keepDays)} days` : ''};{' '}
                {overview.retention.keepPreSync} before-sync backups
              </dd>
            </dl>
          </div>
          <div className="card">
            <strong>Back up now</strong>
            <div className="form top-gap">
              <TargetPicker targets={targets} label="Instances" />
              <fieldset className="picker">
                <legend>To</legend>
                {overview.destinations.map((d) => (
                  <label key={d.id}>
                    <input
                      type="checkbox"
                      checked={dests === null || dests.includes(d.id)}
                      onChange={() => {
                        const all = overview.destinations.map((x) => x.id);
                        const cur = dests ?? all;
                        const next = cur.includes(d.id) ? cur.filter((x) => x !== d.id) : [...cur, d.id];
                        setDests(next.length === all.length ? null : next);
                      }}
                    />
                    {d.id}
                  </label>
                ))}
              </fieldset>
              <button
                type="button"
                className="primary"
                disabled={busy || targets.names.length === 0 || dests?.length === 0}
                onClick={() => void backupNow()}
              >
                {busy ? 'Working…' : 'Back up now'}
              </button>
            </div>
          </div>
        </section>
      )}

      {lastRun && (
        <ResultsPanel
          title="Backup"
          results={lastRun.results.map((r) =>
            r.ok
              ? { instance: `${r.instance} → ${r.destination ?? ''}`, ok: true, data: null }
              : { instance: `${r.instance}${r.destination ? ` → ${r.destination}` : ''}`, ok: false, error: r.error ?? 'failed' }
          )}
          onClose={() => {
            setLastRun(null);
          }}
        />
      )}
      {restoreResults && (
        <ResultsPanel
          title="Restore"
          results={restoreResults}
          onClose={() => {
            setRestoreResults(null);
          }}
        />
      )}

      {overview && !noDestinations && (
        <>
          <div className="toolbar">
            <input
              type="search"
              placeholder="Filter by instance, reason or destination"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
              }}
            />
            <span className="muted">{shown.length} backup(s)</span>
          </div>
          <div className="table-wrap">
            <table className="matrix">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Instance</th>
                  <th>Reason</th>
                  <th>Destination</th>
                  <th className="num">Size</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.map((b) => (
                  <tr key={`${b.destination}:${b.name}`}>
                    <td className="nowrap">{new Date(b.time).toLocaleString()}</td>
                    <td>
                      {b.instance ?? <span className="muted">{b.instanceSlug} (not configured)</span>}
                      {b.encrypted && <span className="tag">encrypted</span>}
                    </td>
                    <td className="small">{b.reason}</td>
                    <td>{b.destination}</td>
                    <td className="num">{size(b.size)}</td>
                    <td className="actions">
                      <a
                        className="button small"
                        href={`/api/backups/download?destination=${encodeURIComponent(b.destination)}&name=${encodeURIComponent(b.name)}`}
                        download
                      >
                        Download
                      </a>
                      <button
                        type="button"
                        className="small"
                        onClick={() => {
                          setRestoring(b);
                        }}
                      >
                        Restore…
                      </button>
                      <button type="button" className="small danger" onClick={() => void remove(b)}>
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
                {shown.length === 0 && (
                  <tr>
                    <td colSpan={6} className="muted center">
                      No backups yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {restoring && (
        <RestoreDialog
          backup={restoring}
          onClose={() => {
            setRestoring(null);
          }}
          onDone={(r) => {
            setRestoring(null);
            setRestoreResults(r);
          }}
        />
      )}
    </>
  );
}

function RestoreDialog({
  backup,
  onClose,
  onDone,
}: {
  backup: BackupItem;
  onClose: () => void;
  onDone: (r: InstanceResult[]) => void;
}) {
  const instances = useInstances();
  const [instance, setInstance] = useState(backup.instance ?? '');
  const confirm = useConfirmChange();
  const [config, setConfig] = useState(false);
  const [dhcp, setDhcp] = useState(false);
  const [tables, setTables] = useState<Record<string, boolean>>(
    Object.fromEntries(TELEPORTER_GRAVITY_TABLES.map((t) => [t, true]))
  );
  const { busy, error, run } = useBusy();

  const restore = async () => {
    const target = await confirm({
      title: 'Restore backup',
      hosts: [instance],
      from: backup.instance === instance ? undefined : backup.instance,
      detail: (
        <>
          The selected parts are replaced with those of the backup of {backup.instance ?? `${backup.instanceSlug}, which is no longer here`} from{' '}
          {new Date(backup.time).toLocaleString()}.
        </>
      ),
      action: 'Restore',
      danger: true,
    });
    if (!target) return;
    const r = await run(() =>
      postJson<{ results: InstanceResult[] }>('/api/backups/restore', {
        destination: backup.destination,
        name: backup.name,
        instance,
        crossSite: target.crossSite,
        parts: { config, dhcp_leases: dhcp, gravity: tables },
      })
    );
    if (r) onDone(r.results);
  };

  return (
    <Modal title="Restore backup" onClose={onClose}>
      <div className="form">
        <p className="small">
          {backup.instance ?? backup.instanceSlug} · {new Date(backup.time).toLocaleString()} · {backup.destination}
        </p>
        <label>
          Restore into
          <select
            value={instance}
            onChange={(e) => {
              setInstance(e.target.value);
            }}
          >
            {!instance && <option value="">Choose a Pi-hole</option>}
            {instances.map((i) => (
              <option key={i.name}>{i.name}</option>
            ))}
          </select>
        </label>
        <fieldset className="group">
          <legend>What to restore</legend>
          <div className="row gap wrap">
            {TELEPORTER_GRAVITY_TABLES.map((t) => (
              <label key={t} className="inline">
                <input
                  type="checkbox"
                  checked={own(tables, t) ?? false}
                  onChange={(e) => {
                    setTables({ ...tables, [t]: e.target.checked });
                  }}
                />{' '}
                {t}
              </label>
            ))}
          </div>
          <label className="inline">
            <input
              type="checkbox"
              checked={dhcp}
              onChange={(e) => {
                setDhcp(e.target.checked);
              }}
            />{' '}
            DHCP leases
          </label>
          <label className="inline">
            <input
              type="checkbox"
              checked={config}
              onChange={(e) => {
                setConfig(e.target.checked);
              }}
            />{' '}
            Configuration (pihole.toml)
          </label>
          {config && (
            <div className="note small">
              Restoring the configuration also restores the web password and network settings from the backup, which can
              lock this app out of the instance.
            </div>
          )}
        </fieldset>
        <div className="note small">
          Sync jobs act on the restored state: a one-way target is overwritten by its source on the next run, and a
          two-way participant spreads what it now holds. Disable such jobs first if that isn&apos;t what you want.
        </div>
        <ErrorBox error={error} />
        <div className="row gap end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="danger" disabled={busy || !instance} onClick={() => void restore()}>
            {busy ? 'Restoring…' : 'Restore'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
