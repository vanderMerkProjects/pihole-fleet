import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { own } from '../../shared/safe.js';
import type { DnsRecordEntry, InstanceResult, Matrix } from '../../shared/types.js';
import { postJson, type Results } from '../api';
import {
  ErrorBox,
  InstanceErrors,
  InstancePicker,
  Modal,
  noneSelected,
  requestInstances,
  ResultsPanel,
  type Selection,
  StatusBadge,
  useBusy,
} from '../components';
import { useInstances, useSiteGet } from '../instances';
import { latestOnly } from '../latest';

type Kind = 'hosts' | 'cname';

const DEFS: Record<Kind, { title: string; keyLabel: string; valueLabel: string; placeholder: string; help: string }> = {
  hosts: {
    title: 'DNS records',
    keyLabel: 'Hostname(s)',
    valueLabel: 'IP',
    placeholder: '192.168.1.10 nas.lan\n192.168.1.11 printer.lan printer',
    help: 'One record per line: IP address, then one or more hostnames.',
  },
  cname: {
    title: 'CNAME records',
    keyLabel: 'Alias',
    valueLabel: 'Target',
    placeholder: 'files.lan,nas.lan\nmedia.lan,nas.lan,300',
    help: 'One record per line: alias,target[,ttl]. The target must be known to Pi-hole (local record or cache).',
  },
};

export function DnsRecords() {
  // Every tab switch starts a new view generation. Data, results and errors
  // belong to the generation that requested them, so a late answer from an
  // earlier visit never shows up in the current one.
  const [view, setView] = useState<{ kind: Kind; gen: number }>({ kind: 'hosts', gen: 0 });
  const kind = view.kind;
  const viewRef = useRef(view);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  const switchKind = (k: Kind) => {
    setView((v) => (v.kind === k ? v : { kind: k, gen: v.gen + 1 }));
  };
  const def = own(DEFS, kind) ?? DEFS.hosts;
  const instances = useInstances();
  const [loaded, setLoaded] = useState<{ gen: number; matrix: Matrix<DnsRecordEntry> } | null>(null);
  const matrix = loaded?.gen === view.gen ? loaded.matrix : null;
  const [onlyDiff, setOnlyDiff] = useState(false);
  const [search, setSearch] = useState('');
  // A dialog keeps the tab it was opened on: switching tabs behind it never
  // sends its records to the other kind's endpoint.
  const [adding, setAdding] = useState<{ kind: Kind; gen: number } | null>(null);
  const [syncing, setSyncing] = useState<{ origin: { kind: Kind; gen: number }; keys: string[] } | null>(null);
  const [results, setResults] = useState<{ gen: number; title: string; results: InstanceResult[] } | null>(null);
  const [failure, setFailure] = useState<{ gen: number; error: unknown } | null>(null);
  const [busy, setBusy] = useState(false);
  const error = failure?.gen === view.gen ? failure.error : null;

  // Loads the matrix for the *current* view. Only the most recent request's
  // answer is used: an answer for an earlier view, or an older load of the
  // same view (e.g. one started before a write finished), is dropped.
  const [startLoad] = useState(latestOnly);
  const get = useSiteGet();
  const load = useCallback(async (target: { kind: Kind; gen: number }) => {
    const latest = startLoad();
    const current = () => latest() && viewRef.current.gen === target.gen;
    try {
      const m = await get<Matrix<DnsRecordEntry>>(`/api/dns/${target.kind}`);
      if (current()) {
        setLoaded({ gen: target.gen, matrix: m });
        setFailure(null);
      }
    } catch (e) {
      if (current()) setFailure({ gen: target.gen, error: e });
    }
  }, [get, startLoad]);

  useEffect(() => {
    setFailure(null);
    void load(view);
  }, [view, load]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (matrix?.rows ?? []).filter(
      (r) =>
        (!onlyDiff || r.status !== 'same') &&
        (!q || r.key.includes(q) || Object.values(r.entries).some((e) => e?.value.toLowerCase().includes(q)))
    );
  }, [matrix, onlyDiff, search]);

  // After a write: show its result only in the view that started it, and
  // reload whenever the user is (again) on that write's tab, so returning to
  // it never leaves data from before the write.
  const after = async (origin: { kind: Kind; gen: number }, title: string, r: Results | undefined) => {
    if (!r) return;
    if (viewRef.current.gen === origin.gen) setResults({ gen: origin.gen, title, results: r.results });
    if (viewRef.current.kind === origin.kind) await load(viewRef.current);
  };

  const remove = async (key: string) => {
    if (!window.confirm(`Delete ${key} from all instances?`)) return;
    const origin = viewRef.current;
    setBusy(true);
    try {
      const r = await postJson<Results>(`/api/dns/${origin.kind}/delete`, { keys: [key] });
      await after(origin, 'Delete', r);
    } catch (e) {
      if (viewRef.current.gen === origin.gen) setFailure({ gen: origin.gen, error: e });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <header className="page-head">
        <h1>Local DNS</h1>
        <div className="row gap">
          <div className="tabs" role="tablist">
            {(Object.keys(DEFS) as Kind[]).map((k) => (
              <button type="button" key={k} role="tab" aria-selected={k === kind} className={k === kind ? 'active' : ''} onClick={() => { switchKind(k); }}>
                {(own(DEFS, k) ?? DEFS.hosts).title}
              </button>
            ))}
          </div>
          <button type="button" className="primary" onClick={() => { setAdding(view); }}>
            Add records
          </button>
        </div>
      </header>
      <ErrorBox error={error} />
      {matrix && <InstanceErrors errors={matrix.errors} />}
      {results && results.gen === view.gen && (
        <ResultsPanel
          title={results.title}
          results={results.results}
          onClose={() => {
            setResults(null);
          }}
        />
      )}
      <div className="toolbar">
        <input type="search" placeholder="Search" value={search} onChange={(e) => { setSearch(e.target.value); }} />
        <label>
          <input type="checkbox" checked={onlyDiff} onChange={(e) => { setOnlyDiff(e.target.checked); }} /> Only differences
        </label>
      </div>
      <div className="table-wrap">
        <table className="matrix">
          <thead>
            <tr>
              <th>{def.keyLabel}</th>
              {instances.map((i) => (
                <th key={i.name}>{i.name}</th>
              ))}
              <th>status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className={r.status}>
                <td className="mono">{r.key}</td>
                {instances.map((i) => {
                  const e = own(r.entries, i.name);
                  return (
                    <td key={i.name} className="mono">
                      {e ? e.value : <span className="cell missing">✗</span>}
                    </td>
                  );
                })}
                <td>
                  <StatusBadge status={r.status} />
                </td>
                <td className="actions">
                  {r.status !== 'same' && (
                    <button type="button" className="small" onClick={() => { setSyncing({ origin: view, keys: [r.key] }); }}>
                      Sync
                    </button>
                  )}
                  <button type="button" className="small danger" onClick={() => void remove(r.key)} disabled={busy}>
                    Delete
                  </button>
                </td>
              </tr>
            ))}
            {matrix && rows.length === 0 && (
              <tr>
                <td colSpan={3 + instances.length} className="muted center">
                  No records.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {adding && (
        <AddRecords
          kind={adding.kind}
          onClose={() => { setAdding(null); }}
          onDone={async (r) => {
            setAdding(null);
            await after(adding, 'Add records', r);
          }}
        />
      )}
      {syncing && (
        <SyncRecords
          kind={syncing.origin.kind}
          keys={syncing.keys}
          onClose={() => { setSyncing(null); }}
          onDone={async (r) => {
            setSyncing(null);
            await after(syncing.origin, 'Sync', r);
          }}
        />
      )}
    </>
  );
}

function AddRecords({ kind, onClose, onDone }: { kind: Kind; onClose: () => void; onDone: (r: Results | undefined) => Promise<void> }) {
  const def = own(DEFS, kind) ?? DEFS.hosts;
  const [text, setText] = useState('');
  const [targets, setTargets] = useState<Selection>(null);
  const { busy, error, run } = useBusy();
  const records = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (
    <Modal title={`Add ${def.title}`} onClose={onClose}>
      <div className="form">
        <p className="muted small">{def.help} A record with the same name but a different value is replaced.</p>
        <textarea rows={6} className="mono" value={text} onChange={(e) => { setText(e.target.value); }} placeholder={def.placeholder} />
        <InstancePicker value={targets} onChange={setTargets} />
        <ErrorBox error={error} />
        <div className="row gap end">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="button"
            className="primary"
            disabled={busy || records.length === 0 || noneSelected(targets)}
            onClick={() => void run(() => postJson<Results>(`/api/dns/${kind}/apply`, { records, instances: requestInstances(targets) })).then((r) => r && onDone(r))}
          >
            {busy ? 'Applying…' : `Apply ${records.length || ''}`}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function SyncRecords({ kind, keys, onClose, onDone }: { kind: Kind; keys: string[]; onClose: () => void; onDone: (r: Results | undefined) => Promise<void> }) {
  const instances = useInstances();
  const [source, setSource] = useState(instances[0]?.name ?? '');
  const { busy, error, run } = useBusy();
  return (
    <Modal title={`Sync ${keys.join(', ')}`} onClose={onClose}>
      <div className="form">
        <p className="muted small">The other instances will get the source's value; if the source has no such record, it's deleted from them.</p>
        <label>
          Source instance
          <select value={source} onChange={(e) => { setSource(e.target.value); }}>
            {instances.map((i) => (
              <option key={i.name}>{i.name}</option>
            ))}
          </select>
        </label>
        <ErrorBox error={error} />
        <div className="row gap end">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="button"
            className="primary"
            disabled={busy}
            onClick={() => void run(() => postJson<Results>(`/api/dns/${kind}/sync`, { keys, source })).then((r) => r && onDone(r))}
          >
            Sync now
          </button>
        </div>
      </div>
    </Modal>
  );
}
