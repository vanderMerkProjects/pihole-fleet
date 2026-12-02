import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { own } from '../../shared/safe.js';
import type { DnsRecordEntry, InstanceResult, Matrix } from '../../shared/types.js';
import { getJson, postJson, type Results } from '../api';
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
import { useInstances } from '../instances';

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
  const [kind, setKind] = useState<Kind>('hosts');
  const def = own(DEFS, kind) ?? DEFS.hosts;
  const instances = useInstances();
  // Tagged with the kind it was loaded for, so a stale hosts matrix can never
  // drive actions on the CNAME tab (or vice versa).
  const [loaded, setLoaded] = useState<{ kind: Kind; matrix: Matrix<DnsRecordEntry> } | null>(null);
  const matrix = loaded?.kind === kind ? loaded.matrix : null;
  const [onlyDiff, setOnlyDiff] = useState(false);
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const [syncKeys, setSyncKeys] = useState<string[] | null>(null);
  const [results, setResults] = useState<{ title: string; results: InstanceResult[] } | null>(null);
  const { busy, error, run } = useBusy();

  const latest = useRef(0);
  const load = useCallback(async () => {
    const seq = ++latest.current;
    const m = await getJson<Matrix<DnsRecordEntry>>(`/api/dns/${kind}`);
    if (seq === latest.current) setLoaded({ kind, matrix: m });
  }, [kind]);

  useEffect(() => {
    setResults(null);
    void run(load);
  }, [load, run]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (matrix?.rows ?? []).filter(
      (r) =>
        (!onlyDiff || r.status !== 'same') &&
        (!q || r.key.includes(q) || Object.values(r.entries).some((e) => e?.value.toLowerCase().includes(q)))
    );
  }, [matrix, onlyDiff, search]);

  // A write belongs to the tab it was started on: if the user switched tabs
  // meanwhile, its result and reload must not touch the other tab's view
  // (that tab reloads its own data when it is shown again).
  const kindRef = useRef(kind);
  useEffect(() => {
    kindRef.current = kind;
  }, [kind]);
  const after = async (origin: Kind, title: string, r: Results | undefined) => {
    if (!r || origin !== kindRef.current) return;
    setResults({ title, results: r.results });
    await run(load);
  };

  const remove = async (key: string) => {
    if (!window.confirm(`Delete ${key} from all instances?`)) return;
    const origin = kind;
    await after(origin, 'Delete', await run(() => postJson<Results>(`/api/dns/${origin}/delete`, { keys: [key] })));
  };

  return (
    <>
      <header className="page-head">
        <h1>Local DNS</h1>
        <div className="row gap">
          <div className="tabs" role="tablist">
            {(Object.keys(DEFS) as Kind[]).map((k) => (
              <button type="button" key={k} role="tab" aria-selected={k === kind} className={k === kind ? 'active' : ''} onClick={() => { setKind(k); }}>
                {(own(DEFS, k) ?? DEFS.hosts).title}
              </button>
            ))}
          </div>
          <button type="button" className="primary" onClick={() => { setAdding(true); }}>
            Add records
          </button>
        </div>
      </header>
      <ErrorBox error={error} />
      {matrix && <InstanceErrors errors={matrix.errors} />}
      {results && <ResultsPanel title={results.title} results={results.results} onClose={() => { setResults(null); }} />}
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
                    <button type="button" className="small" onClick={() => { setSyncKeys([r.key]); }}>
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
      {adding && <AddRecords kind={kind} onClose={() => { setAdding(false); }} onDone={async (r) => { setAdding(false); await after(kind, 'Add records', r); }} />}
      {syncKeys && (
        <SyncRecords
          kind={kind}
          keys={syncKeys}
          onClose={() => { setSyncKeys(null); }}
          onDone={async (r) => {
            setSyncKeys(null);
            await after(kind, 'Sync', r);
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
