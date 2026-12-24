import { useCallback, useEffect, useState } from 'react';
import type { DiagnosisMessage, DiagnosisMessages, InstanceResult } from '../../shared/types.js';
import { postJson, type Results } from '../api';
import { ErrorBox, InstanceErrors, ResultsPanel, useBusy } from '../components';
import { useSiteGet } from '../instances';
import { latestOnly } from '../latest';
import { useConfirmChange } from '../targets';

// Rendered as text, so React escapes it, also when only the HTML version exists.
const MessageText = ({ m }: { m: DiagnosisMessage }) => <>{m.plain || m.html}</>;

// Pi-hole's diagnosis messages (its Tools → Pi-hole diagnosis page) for every
// instance. Messages are shown as Pi-hole's plain text; its HTML version is
// never rendered as markup.
export function Messages() {
  const [data, setData] = useState<DiagnosisMessages | null>(null);
  const [failed, setFailed] = useState<InstanceResult[] | null>(null);
  const { busy, error, run } = useBusy();
  const [startLoad] = useState(latestOnly);
  const get = useSiteGet();
  const confirm = useConfirmChange();
  const load = useCallback(
    () =>
      run(async () => {
        const latest = startLoad();
        const d = await get<DiagnosisMessages>('/api/messages');
        if (latest()) setData(d);
      }),
    [get, run, startLoad]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const dismiss = async (m: DiagnosisMessage) => {
    const target = await confirm({ title: `Dismiss a ${m.type} message`, hosts: [m.instance], detail: <MessageText m={m} />, action: 'Dismiss' });
    if (!target) return;
    const r = await run(() => postJson<Results>('/api/messages/dismiss', { instance: m.instance, id: m.id }));
    if (!r) return;
    // A dismissed message simply leaves the list; only a failure is reported.
    setFailed(r.results.some((x) => !x.ok) ? r.results : null);
    await load();
  };

  return (
    <>
      <header className="page-head">
        <h1>Diagnosis messages</h1>
        <button type="button" onClick={() => void load()} disabled={busy}>
          Refresh
        </button>
      </header>
      <ErrorBox error={error} />
      {failed && <ResultsPanel title="Dismiss" results={failed} onClose={() => { setFailed(null); }} />}
      {data && <InstanceErrors errors={data.errors} />}
      {data?.messages.length === 0 && (
        <div className="card muted">
          {Object.keys(data.errors).length ? 'No diagnosis messages on the other instances.' : 'No diagnosis messages.'}
        </div>
      )}
      {data && data.messages.length > 0 && (
        <div className="table-wrap">
          <table className="matrix">
            <thead>
              <tr>
                <th>Time</th>
                <th>Instance</th>
                <th>Type</th>
                <th>Message</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.messages.map((m) => (
                <tr key={`${m.instance}:${String(m.id)}`}>
                  <td className="nowrap">{m.timestamp ? new Date(m.timestamp * 1000).toLocaleString() : '—'}</td>
                  <td>{m.instance}</td>
                  <td className="mono">{m.type}</td>
                  <td className="wrap-words"><MessageText m={m} /></td>
                  <td>
                    <button type="button" onClick={() => void dismiss(m)} disabled={busy}>
                      Dismiss
                    </button>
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
