import { useState } from 'react';
import type { InstanceResult } from '../../shared/types.js';
import { postJson, type Results } from '../api';
import { ErrorBox, ResultsPanel, useBusy } from '../components';
import { useInstances } from '../instances';
import { TargetPicker, useConfirmChange, useTargets } from '../targets';
import { GravityRunner } from './Entries';

export function Tools() {
  const instances = useInstances();
  const [gravity, setGravity] = useState(false);
  const targets = useTargets();
  const confirm = useConfirmChange();
  const [results, setResults] = useState<InstanceResult[] | null>(null);
  const { busy, error, run } = useBusy();

  const restart = async () => {
    const target = await confirm({
      title: 'Restart DNS',
      hosts: targets.names,
      detail: 'The DNS resolver restarts on one Pi-hole at a time. The DNS cache is emptied.',
      action: 'Restart DNS',
      danger: true,
    });
    if (!target) return;
    const r = await run(() => postJson<Results>('/api/actions/restartdns', target));
    if (r) setResults(r.results);
  };

  return (
    <>
      <header className="page-head">
        <h1>Tools &amp; backups</h1>
      </header>
      <ErrorBox error={error} />
      {results && <ResultsPanel title="Restart DNS" results={results} onClose={() => { setResults(null); }} />}

      <section className="card">
        <h2>Teleporter backups</h2>
        <p className="muted small">Download a full backup (settings, lists, groups, clients) from each Pi-hole.</p>
        <div className="row gap wrap">
          {instances.map((i) => (
            <a key={i.name} className="button" href={`/api/teleporter/${encodeURIComponent(i.name)}`} download>
              Download {i.name}
            </a>
          ))}
        </div>
      </section>

      <section className="card">
        <h2>Gravity</h2>
        {gravity ? (
          <GravityRunner onClose={() => { setGravity(false); }} />
        ) : (
          <button type="button" onClick={() => { setGravity(true); }}>Update gravity…</button>
        )}
      </section>

      <section className="card">
        <h2>Restart DNS resolver</h2>
        <p className="muted small">Instances restart one at a time; the next waits until the previous answers again.</p>
        <div className="row gap">
          <TargetPicker targets={targets} label="Instances" />
          <button type="button" className="danger" onClick={() => void restart()} disabled={busy || targets.names.length === 0}>
            {busy ? 'Restarting…' : 'Restart'}
          </button>
        </div>
      </section>

      <section className="card">
        <h2>Instances</h2>
        <table className="compact">
          <tbody>
            {instances.map((i) => (
              <tr key={i.name}>
                <td>{i.name}</td>
                <td>
                  <a href={`${i.url}/admin/`} target="_blank" rel="noreferrer noopener">
                    {i.url}/admin/
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
