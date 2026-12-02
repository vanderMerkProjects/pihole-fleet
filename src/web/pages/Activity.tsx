import { useCallback, useEffect, useState } from 'react';
import type { AuditEntry } from '../../shared/types.js';
import { getJson } from '../api';
import { ErrorBox, useBusy } from '../components';

export function Activity() {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const { busy, error, run } = useBusy();
  const load = useCallback(() => run(async () => { setEntries(await getJson<AuditEntry[]>('/api/audit')); }), [run]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <header className="page-head">
        <h1>Activity</h1>
        <button type="button" onClick={() => void load()} disabled={busy}>
          Refresh
        </button>
      </header>
      <ErrorBox error={error} />
      <p className="muted small">Changes made through this app since it started. The container log keeps the full history.</p>
      <div className="table-wrap">
        <table className="matrix">
          <thead>
            <tr>
              <th>Time</th>
              <th>User</th>
              <th>Action</th>
              <th>Detail</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {entries?.map((e) => (
              <tr key={e.id}>
                <td className="nowrap">{new Date(e.time).toLocaleString()}</td>
                <td>{e.user}</td>
                <td className="mono">{e.action}</td>
                <td className="wrap-any">{e.detail}</td>
                <td>
                  {e.results.map((r) => (
                    <div key={r.instance} title={r.error}>
                      <span className={`dot ${r.ok ? 'ok' : 'bad'}`} /> {r.instance}
                      {!r.ok && <span className="muted small"> — {r.error}</span>}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
            {entries && entries.length === 0 && (
              <tr>
                <td colSpan={5} className="muted center">
                  No changes yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
