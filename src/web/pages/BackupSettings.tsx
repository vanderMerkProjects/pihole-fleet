import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  BackupDestinationInput,
  BackupDestinationSettingsView,
  BackupPolicyInput,
  BackupSettingSource,
  BackupSettingsView,
  SyncSchedule,
} from '../../shared/types.js';
import { getJson, postJson, sendJson } from '../api';
import { ErrorBox, InstancePicker, Modal, ScheduleEditor, type Selection, useBusy } from '../components';
import { useInstances, useNamedSelection } from '../instances';

// Where backups go, when they run and how many are kept. Settings from the
// environment or config file are read-only here; the others are stored by
// the app.
export function BackupSettings() {
  const [view, setView] = useState<BackupSettingsView | null>(null);
  const [editing, setEditing] = useState<BackupDestinationSettingsView | 'new' | null>(null);
  // Kept here: the form below starts over from the saved settings.
  const [policySaved, setPolicySaved] = useState(false);
  const { busy, error, run } = useBusy();

  const load = useCallback(async () => {
    const v = await run(() => getJson<BackupSettingsView>('/api/admin/backups'));
    if (v) setView(v);
  }, [run]);
  useEffect(() => {
    void load();
  }, [load]);

  // A save in an editor closes that editor; other changes only reload, so an
  // editor that is open keeps its draft. Add and Edit wait while a change or
  // reload runs, so no editor opens for a destination that is being removed.
  const changed = async (from?: BackupDestinationSettingsView | 'new') => {
    setEditing((current) => (from !== undefined && current === from ? null : current));
    setPolicySaved(false);
    await load();
  };
  const remove = async (id: string) => {
    if (!window.confirm(`Remove the destination ${id}? Backups stored there are left in place, but this app no longer lists or prunes them.`)) return;
    if (await run(() => sendJson('DELETE', `/api/admin/backups/destinations/${encodeURIComponent(id)}`))) await changed();
  };
  const setBuiltIn = async (enabled: boolean) => {
    if (
      !enabled &&
      !window.confirm('Turn off the built-in backups folder in DATA_DIR? Backups already there are left in place, but this app no longer lists or prunes them.')
    ) {
      return;
    }
    if (await run(() => sendJson('PUT', '/api/admin/backups/builtin', { enabled }))) await changed();
  };

  return (
    <>
      <header className="page-head">
        <h1>Backup settings</h1>
        <div className="row gap">
          <Link className="button" to="/backups">
            Backups
          </Link>
          {/* One editor at a time: a save then always belongs to the open one. */}
          <button type="button" className="primary" disabled={busy || editing !== null} onClick={() => { setEditing('new'); }}>
            Add destination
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
      {view && view.destinations.length === 0 && (
        <div className="card muted">No destinations yet. Add a folder, an S3 bucket or a WebDAV share to store backups in.</div>
      )}
      {view && view.destinations.length > 0 && (
        <div className="table-wrap card">
          <table>
            <thead>
              <tr>
                <th>Id</th>
                <th>Type</th>
                <th>Where</th>
                <th>Set by</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {view.destinations.map((d) => (
                <tr key={d.id}>
                  <td>
                    <b>{d.id}</b>
                  </td>
                  <td>{TYPE_LABELS[d.type]}</td>
                  <td className="mono wrap-any">{d.target}</td>
                  <td>
                    <SourceTag source={d.source} />
                  </td>
                  <td className="nowrap">
                    {d.source === 'default' && (
                      <div className="row gap end">
                        <button type="button" disabled={busy || editing !== null} onClick={() => void setBuiltIn(false)}>
                          Turn off
                        </button>
                      </div>
                    )}
                    {d.source === 'app' && (
                      <div className="row gap end">
                        <button type="button" disabled={busy || editing !== null} onClick={() => { setEditing(d); }}>
                          Edit
                        </button>
                        <button type="button" className="danger" disabled={busy || editing !== null} onClick={() => void remove(d.id)}>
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
      {view?.builtIn.available && view.builtIn.enabled && (
        <p className="muted small">
          The built-in destination is the <span className="mono">backups</span> folder in DATA_DIR, used while the environment
          and config file name no destination.
        </p>
      )}
      {view?.builtIn.available && !view.builtIn.enabled && (
        <div className="row gap">
          <span className="muted small">
            The built-in <span className="mono">backups</span> folder in DATA_DIR is turned off.
          </span>
          <button type="button" disabled={busy || editing !== null} onClick={() => void setBuiltIn(true)}>
            Turn on
          </button>
        </div>
      )}
      <p className="muted small">
        Every backup is stored in every destination. A folder is a path inside the container: mount a NAS share or USB disk
        there. {view?.encryption ? 'New backups are encrypted with your backup passphrase.' : 'Set BACKUP_PASSPHRASE to encrypt new backups.'}
      </p>
      {view && (
        <PolicyForm
          // Starts over only when the saved policy changes, not with destinations.
          key={JSON.stringify([view.schedule, view.instances, view.retention])}
          view={view}
          saved={policySaved}
          onSaved={() => {
            setPolicySaved(true);
            void load();
          }}
        />
      )}
      {editing && (
        <DestinationForm
          key={editing === 'new' ? 'new' : editing.id}
          existing={editing === 'new' ? null : editing}
          onClose={() => { setEditing(null); }}
          onSaved={() => void changed(editing)}
        />
      )}
    </>
  );
}

const TYPE_LABELS = { local: 'Folder', s3: 'S3', webdav: 'WebDAV' } as const;

function SourceTag({ source }: { source: BackupSettingSource }) {
  if (source === 'env') return <span className="tag">environment</span>;
  if (source === 'default') return <span className="tag">built in</span>;
  return <span className="tag allow">this app</span>;
}

const ENV_NOTE = 'Set in the environment or config file; change it there.';

// Schedule, instances and retention. Settings from the environment are shown
// but not sent.
function PolicyForm({ view, saved, onSaved }: { view: BackupSettingsView; saved: boolean; onSaved: () => void }) {
  const r = view.retention;
  const [schedule, setSchedule] = useState<SyncSchedule>(view.schedule.value);
  const all = useInstances();
  const named = useNamedSelection();
  const [instances, setInstances] = useState<Selection>(
    view.instances.value.length ? view.instances.value : named ? view.instances.effective : null
  );
  const [chose, setChose] = useState(false);
  const [keepLast, setKeepLast] = useState(String(r.keepLast.value));
  const [keepDays, setKeepDays] = useState(r.keepDays.value === null ? '' : String(r.keepDays.value));
  const [keepPreSync, setKeepPreSync] = useState(String(r.keepPreSync.value));
  const { busy, error, run } = useBusy();
  const env = (s: BackupSettingSource) => s === 'env';

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const retention: NonNullable<BackupPolicyInput['retention']> = {};
    if (!env(r.keepLast.source)) retention.keepLast = Number(keepLast);
    if (!env(r.keepPreSync.source)) retention.keepPreSync = Number(keepPreSync);
    if (!env(r.keepDays.source)) retention.keepDays = keepDays.trim() ? Number(keepDays) : null;
    const body: BackupPolicyInput = {
      retention,
      ...(env(view.schedule.source) ? {} : { schedule }),
      // An empty selection stays one, and so follows its site, until another is made.
      ...(env(view.instances.source) || (!chose && view.instances.value.length === 0)
        ? {}
        : { instances: instances ?? (named ? all.map((i) => i.name) : []) }),
    };
    if (await run(() => sendJson('PUT', '/api/admin/backups/settings', body))) onSaved();
  };

  return (
    <form className="card form top-gap" onSubmit={(e) => void save(e)}>
      <strong>Schedule and retention</strong>
      <fieldset className="group">
        <legend>Automatic backups</legend>
        <ScheduleEditor
          value={schedule}
          onChange={setSchedule}
          minMinutes={5}
          defaultCron="0 3 * * *"
          disabled={env(view.schedule.source)}
        />
        {env(view.schedule.source) && <p className="muted small">{ENV_NOTE}</p>}
      </fieldset>
      {env(view.instances.source) ? (
        <p className="muted small">
          Instances: {(named ? view.instances.effective : view.instances.value).join(', ') || (named ? 'none' : 'all')}. {ENV_NOTE}
        </p>
      ) : (
        <InstancePicker value={instances} onChange={(v) => { setInstances(v); setChose(true); }} label="Instances to back up" />
      )}
      <fieldset className="group">
        <legend>Keep</legend>
        <div className="row gap wrap">
          <label>
            Backups per instance
            <input type="number" min={1} value={keepLast} disabled={env(r.keepLast.source)} required onChange={(e) => { setKeepLast(e.target.value); }} />
          </label>
          <label>
            Before-sync backups per instance
            <input
              type="number"
              min={1}
              value={keepPreSync}
              disabled={env(r.keepPreSync.source)}
              required
              onChange={(e) => { setKeepPreSync(e.target.value); }}
            />
          </label>
          <label>
            At most this many days (empty: no limit)
            <input type="number" min={1} value={keepDays} disabled={env(r.keepDays.source)} onChange={(e) => { setKeepDays(e.target.value); }} />
          </label>
        </div>
        {(env(r.keepLast.source) || env(r.keepPreSync.source) || env(r.keepDays.source)) && (
          <p className="muted small">Greyed-out values are set in the environment or config file.</p>
        )}
      </fieldset>
      <ErrorBox error={error} />
      {saved && <p className="small">Saved.</p>}
      <div className="row gap end">
        <button type="submit" className="primary" disabled={busy || (chose && instances?.length === 0)}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  );
}

function DestinationForm({
  existing,
  onClose,
  onSaved,
}: {
  existing: BackupDestinationSettingsView | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const f = existing?.fields ?? null;
  const [id, setId] = useState(existing?.id ?? '');
  const [type, setType] = useState<BackupDestinationInput['type']>(existing?.type ?? 'local');
  const [path, setPath] = useState(f?.type === 'local' ? f.path : '');
  const [endpoint, setEndpoint] = useState(f?.type === 's3' ? (f.endpoint ?? '') : '');
  const [region, setRegion] = useState(f?.type === 's3' ? f.region : 'us-east-1');
  const [bucket, setBucket] = useState(f?.type === 's3' ? f.bucket : '');
  const [prefix, setPrefix] = useState(f?.type === 's3' ? f.prefix : 'pihole-fleet');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [pathStyle, setPathStyle] = useState(f?.type === 's3' ? f.forcePathStyle : false);
  const [pathStyleTouched, setPathStyleTouched] = useState(f?.type === 's3');
  const [url, setUrl] = useState(f?.type === 'webdav' ? f.url : '');
  const [username, setUsername] = useState(f?.type === 'webdav' ? (f.username ?? '') : '');
  const [password, setPassword] = useState('');
  const [insecureTls, setInsecureTls] = useState(f && f.type !== 'local' ? f.insecureTls : false);
  // The fields of the last successful test: the result holds only for them.
  const [testedFor, setTestedFor] = useState<string | null>(null);
  const { busy, error, run } = useBusy();

  const input = (): BackupDestinationInput => {
    if (type === 'local') return { id, type, path };
    if (type === 's3') {
      return {
        id,
        type,
        endpoint,
        region,
        bucket,
        prefix,
        forcePathStyle: pathStyle,
        insecureTls,
        ...(accessKeyId ? { accessKeyId } : {}),
        ...(secretAccessKey ? { secretAccessKey } : {}),
      };
    }
    return { id, type, url, insecureTls, ...(username.trim() ? { username } : {}), ...(password ? { password } : {}) };
  };
  const base = existing ? `/api/admin/backups/destinations/${encodeURIComponent(existing.id)}` : '/api/admin/backups/destinations';
  const test = async () => {
    const fields = input();
    setTestedFor(null);
    if (await run(() => postJson(`${base}/test`, fields))) setTestedFor(JSON.stringify(fields));
  };
  const tested = testedFor !== null && testedFor === JSON.stringify(input());
  // Saving tests the destination again on the server.
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setTestedFor(null);
    const ok = existing ? await run(() => sendJson('PUT', base, input())) : await run(() => postJson(base, input()));
    if (ok) onSaved();
  };
  // The stored secrets are kept only for the same type of destination.
  const keeps = (set: boolean | undefined) => Boolean(set) && existing?.type === type;
  const s3 = f?.type === 's3' ? f : null;
  const dav = f?.type === 'webdav' ? f : null;
  // ... and the stored S3 keys only for the same store (as on the server).
  const sameStore = s3 !== null && origin(s3.endpoint ?? '') === origin(endpoint);
  const keepsKey = (set: boolean | undefined) => keeps(set) && sameStore;

  return (
    // Not closed while saving: the result belongs to this dialog.
    <Modal title={existing ? `Edit ${existing.id}` : 'Add backup destination'} onClose={busy ? () => undefined : onClose}>
      <form className="form" onSubmit={(e) => void save(e)}>
        <label>
          Id
          <input
            value={id}
            onChange={(e) => { setId(e.target.value); }}
            disabled={existing !== null}
            pattern="[a-z0-9][a-z0-9\-]{0,62}"
            title="Lowercase letters, digits and dashes"
            placeholder="nas"
            required
          />
        </label>
        {existing && (
          <p className="muted small">
            The id stays: sync jobs refer to it. Backups already stored stay where they are, so after a change of place
            this app no longer lists them.
          </p>
        )}
        <label>
          Type
          <select value={type} onChange={(e) => { setType(e.target.value as BackupDestinationInput['type']); }}>
            <option value="local">Folder</option>
            <option value="s3">S3 or compatible (MinIO, B2, R2, …)</option>
            <option value="webdav">WebDAV (Nextcloud, NAS, …)</option>
          </select>
        </label>
        {type === 'local' && (
          <label>
            Folder inside the container
            <input value={path} onChange={(e) => { setPath(e.target.value); }} placeholder="/backups" required />
          </label>
        )}
        {type === 's3' && (
          <>
            <label>
              Endpoint (empty for AWS)
              <input
                type="url"
                value={endpoint}
                onChange={(e) => {
                  setEndpoint(e.target.value);
                  // Most S3-compatible stores want path-style URLs.
                  if (!pathStyleTouched) setPathStyle(e.target.value.trim() !== '');
                }}
                placeholder="https://s3.example.com"
              />
            </label>
            <div className="row gap wrap">
              <label>
                Region
                <input value={region} onChange={(e) => { setRegion(e.target.value); }} required />
              </label>
              <label>
                Bucket
                <input value={bucket} onChange={(e) => { setBucket(e.target.value); }} required />
              </label>
              <label>
                Prefix
                <input value={prefix} onChange={(e) => { setPrefix(e.target.value); }} />
              </label>
            </div>
            <label>
              Access key ID
              <input
                value={accessKeyId}
                onChange={(e) => { setAccessKeyId(e.target.value); }}
                placeholder={keepsKey(s3?.accessKeyIdSet) ? 'unchanged' : ''}
                required={!keepsKey(s3?.accessKeyIdSet)}
                autoComplete="off"
              />
            </label>
            <label>
              Secret access key
              <input
                type="password"
                value={secretAccessKey}
                onChange={(e) => { setSecretAccessKey(e.target.value); }}
                placeholder={keepsKey(s3?.secretAccessKeySet) ? 'unchanged' : ''}
                required={!keepsKey(s3?.secretAccessKeySet)}
                autoComplete="off"
              />
            </label>
            <label className="inline">
              <input
                type="checkbox"
                checked={pathStyle}
                onChange={(e) => {
                  setPathStyle(e.target.checked);
                  setPathStyleTouched(true);
                }}
              />{' '}
              Path-style URLs (most S3-compatible stores)
            </label>
            {keeps(s3?.secretAccessKeySet) && (
              <p className="muted small">The stored keys are kept only for the same endpoint.</p>
            )}
          </>
        )}
        {type === 'webdav' && (
          <>
            <label>
              Folder URL
              <input
                type="url"
                value={url}
                onChange={(e) => { setUrl(e.target.value); }}
                placeholder="https://cloud.example.com/remote.php/dav/files/me/pihole"
                required
              />
            </label>
            <div className="row gap wrap">
              <label>
                Username
                <input value={username} onChange={(e) => { setUsername(e.target.value); }} autoComplete="off" />
              </label>
              <label>
                Password
                <input
                  type="password"
                  value={password}
                  onChange={(e) => { setPassword(e.target.value); }}
                  placeholder={keeps(dav?.passwordSet) ? 'unchanged' : ''}
                  autoComplete="off"
                />
              </label>
            </div>
            {keeps(dav?.passwordSet) && (
              <p className="muted small">The stored password is kept only for the same server and username.</p>
            )}
          </>
        )}
        {type !== 'local' && (
          <label className="inline">
            <input type="checkbox" checked={insecureTls} onChange={(e) => { setInsecureTls(e.target.checked); }} /> Accept a
            self-signed TLS certificate
          </label>
        )}
        <ErrorBox error={error} />
        {tested && <p className="small">Works: a test file was written, read back, listed and deleted again.</p>}
        <div className="row gap end">
          <button type="button" disabled={busy} onClick={onClose}>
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
    </Modal>
  );
}

// The origin of an endpoint URL; '' for none (AWS) or one that isn't valid yet.
function origin(url: string): string {
  if (!url.trim()) return '';
  try {
    return new URL(url.trim()).origin;
  } catch {
    return url.trim();
  }
}
