import { useState, type FormEvent } from 'react';
import type { SiteSettingsInput, SiteSettingsView } from '../../shared/types.js';
import { postJson, sendJson } from '../api';
import { ErrorBox, Modal, useBusy } from '../components';

type Site = SiteSettingsView['sites'][number];

// The sites instances are grouped into, and how sites relate to each other.
export function SitesCard({ view, onChanged }: { view: SiteSettingsView; onChanged: () => Promise<void> }) {
  const [editing, setEditing] = useState<Site | 'new' | null>(null);
  const { busy, error, run } = useBusy();
  const several = view.sites.length > 1;

  const save = async (input: SiteSettingsInput) => {
    if (await run(() => sendJson('PUT', '/api/admin/sites', input))) await onChanged();
  };
  const remove = async (s: Site) => {
    if (!window.confirm(`Remove the site "${s.name}"?`)) return;
    if (await run(() => sendJson('DELETE', `/api/admin/sites/${encodeURIComponent(s.id)}`))) await onChanged();
  };

  // What named no site belonged to one that is gone.
  const adopt = view.sites.some((s) => s.id === view.original) || view.originalFixed || view.defaultFixed ? undefined : view.sites.find((s) => s.id === view.default);

  return (
    <section className="card">
      <div className="row between">
        <h2>Sites</h2>
        <button type="button" onClick={() => { setEditing('new'); }}>
          Add site
        </button>
      </div>
      <p className="muted small">
        Lists, records and settings are compared within a site. A change reaches another site only when it says so.
      </p>
      <ErrorBox error={error} />
      {view.warnings.length > 0 && (
        <div className="note small">
          {view.warnings.map((w) => (
            <div key={w}>{w}</div>
          ))}
          {adopt && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!window.confirm(`Sync jobs, backup selections and API tokens that name no site will belong to "${adopt.name}". Continue?`)) return;
                void save({ default: adopt.id });
              }}
            >
              Use {adopt.name} for them
            </button>
          )}
        </div>
      )}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Site</th>
              <th>Instances</th>
              <th>Default</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {view.sites.map((s) => (
              <tr key={s.id}>
                <td>
                  <b>{s.name}</b> {s.source === 'env' && <span className="tag">config file</span>}
                </td>
                <td>{s.instances.join(', ') || '—'}</td>
                <td>
                  <input
                    type="radio"
                    name="default-site"
                    aria-label={`${s.name} is the default site`}
                    checked={view.default === s.id}
                    disabled={busy || view.defaultFixed}
                    onChange={() => void save({ default: s.id })}
                  />
                </td>
                <td className="nowrap">
                  {s.source === 'app' && (
                    <div className="row gap end">
                      <button type="button" onClick={() => { setEditing(s); }}>
                        Rename
                      </button>
                      {s.removable && (
                        <button type="button" className="danger" disabled={busy} onClick={() => void remove(s)}>
                          Remove
                        </button>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {several && (
        <label className="inline">
          <input
            type="checkbox"
            checked={view.compareAcross}
            disabled={busy || view.compareFixed}
            onChange={(e) => void save({ compareAcross: e.target.checked })}
          />{' '}
          Also compare sites with each other
        </label>
      )}
      {editing && (
        <SiteForm
          existing={editing === 'new' ? null : editing}
          onClose={() => { setEditing(null); }}
          onSaved={() => {
            setEditing(null);
            void onChanged();
          }}
        />
      )}
    </section>
  );
}

function SiteForm({ existing, onClose, onSaved }: { existing: Site | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(existing?.name ?? '');
  const { busy, error, run } = useBusy();
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const ok = existing
      ? await run(() => sendJson('PUT', `/api/admin/sites/${encodeURIComponent(existing.id)}`, { name }))
      : await run(() => postJson('/api/admin/sites', { name }));
    if (ok) onSaved();
  };
  // Stays open while saving, so the answer has a form to close.
  const close = () => {
    if (!busy) onClose();
  };
  return (
    <Modal title={existing ? `Rename ${existing.name}` : 'Add site'} onClose={close}>
      <form className="form" onSubmit={(e) => void save(e)}>
        <label>
          Name
          <input value={name} onChange={(e) => { setName(e.target.value); }} maxLength={64} required />
        </label>
        <ErrorBox error={error} />
        <div className="row gap end">
          <button type="button" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || !name.trim()}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}
