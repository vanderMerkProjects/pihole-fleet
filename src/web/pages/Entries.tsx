import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { own } from '../../shared/safe.js';
import type { InstanceResult, Matrix, MatrixRow } from '../../shared/types.js';
import { postJson, postStream, type Results } from '../api';
import {
  ErrorBox,
  InstanceErrors,
  Modal,
  ResultsPanel,
  StatusBadge,
  useBusy,
} from '../components';
import { useInstances, useSiteGet } from '../instances';
import { latestOnly } from '../latest';
import { useReloadOtherSites } from '../siteReload';
import { TargetPicker, useConfirmChange, useTargets } from '../targets';

type Kind = 'domains' | 'lists' | 'groups' | 'clients';
type Entry = Record<string, unknown> & { comment: string | null; groups?: string[]; enabled?: boolean };

interface KindDef {
  title: string;
  noun: string;
  primary: string; // field with the main identifier
  typeField?: string;
  typeOptions?: string[];
  kindField?: string;
  multiAdd: boolean;
  // The identifying fields can change on edit (the server replaces the entry).
  renamable: boolean;
  hasGroups: boolean;
  hasEnabled: boolean;
  placeholder: string;
}

const DEFS: Record<Kind, KindDef> = {
  domains: {
    title: 'Allow / deny domains',
    noun: 'domain',
    primary: 'domain',
    typeField: 'type',
    typeOptions: ['deny', 'allow'],
    kindField: 'kind',
    multiAdd: true,
    renamable: true,
    hasGroups: true,
    hasEnabled: true,
    placeholder: 'ads.example.com\n(one per line)',
  },
  lists: {
    title: 'Adlists',
    noun: 'list',
    primary: 'address',
    typeField: 'type',
    typeOptions: ['block', 'allow'],
    multiAdd: true,
    renamable: true,
    hasGroups: true,
    hasEnabled: true,
    placeholder: 'https://example.com/hosts.txt\n(one per line)',
  },
  groups: {
    title: 'Groups',
    noun: 'group',
    primary: 'name',
    multiAdd: false,
    renamable: false,
    hasGroups: false,
    hasEnabled: true,
    placeholder: 'kids',
  },
  clients: {
    title: 'Clients',
    noun: 'client',
    primary: 'client',
    multiAdd: true,
    renamable: true,
    hasGroups: true,
    hasEnabled: false,
    placeholder: '192.168.1.20\n00:11:22:33:44:55\n(one per line)',
  },
};

function defOf(kind: Kind): KindDef {
  return own(DEFS, kind) ?? DEFS.domains;
}

function firstEntry(row: MatrixRow<Entry>): Entry | null {
  return Object.values(row.entries).find((e): e is Entry => e != null) ?? null;
}

export function EntriesPage({ kind }: { kind: Kind }) {
  const def = defOf(kind);
  const instances = useInstances();
  const [matrix, setMatrix] = useState<Matrix<Entry> | null>(null);
  const [onlyDiff, setOnlyDiff] = useState(false);
  // Other pages (Search lists) link here with ?search= and ?type=.
  const [params] = useSearchParams();
  const urlSearch = params.get('search') ?? '';
  const urlType = params.get('type') ?? '';
  const [search, setSearch] = useState(urlSearch);
  const [typeFilter, setTypeFilter] = useState(def.typeOptions?.includes(urlType) ? urlType : '');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<{ title: string; results: InstanceResult[]; retry?: (i: string[]) => void } | null>(null);
  const [editing, setEditing] = useState<{ entry: Entry; key: string } | 'new' | null>(null);
  const [syncKeys, setSyncKeys] = useState<string[] | null>(null);
  const [deleteKeys, setDeleteKeys] = useState<string[] | null>(null);
  const [offerGravity, setOfferGravity] = useState(false);
  const { busy, error, run } = useBusy();
  const confirm = useConfirmChange();

  // Following another such link, back/forward, or the sidebar's link without
  // a filter replaces the filter shown.
  useEffect(() => {
    setSearch(urlSearch);
    setTypeFilter(def.typeOptions?.includes(urlType) ? urlType : '');
  }, [urlSearch, urlType, def.typeOptions]);

  // Only the newest load's answer is shown: a refresh still pending when a
  // write's reload starts must not bring back data from before the write.
  const [startLoad] = useState(latestOnly);
  const get = useSiteGet();
  const load = useCallback(async () => {
    const latest = startLoad();
    const m = await get<Matrix<Entry>>(`/api/${kind}`);
    if (latest()) setMatrix(m);
  }, [get, kind, startLoad]);

  useEffect(() => {
    setSelected(new Set());
    setResults(null);
    setOfferGravity(false);
    void run(load);
  }, [load, run]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (matrix?.rows ?? []).filter((r) => {
      if (onlyDiff && r.status === 'same') return false;
      if (q && !r.key.toLowerCase().includes(q) && !String(firstEntry(r)?.comment ?? '').toLowerCase().includes(q))
        return false;
      if (typeFilter && def.typeField && firstEntry(r)?.[def.typeField] !== typeFilter) return false;
      return true;
    });
  }, [matrix, onlyDiff, search, typeFilter, def.typeField]);

  const diffCount = matrix?.rows.filter((r) => r.status !== 'same').length ?? 0;

  const reloadOtherSites = useReloadOtherSites(() => void run(load));

  const afterWrite = async (title: string, r: Results | undefined, retry?: (i: string[]) => void) => {
    if (!r) return;
    setResults({ title, results: r.results, retry });
    if (kind === 'lists' && r.results.some((x) => x.ok)) setOfferGravity(true);
    reloadOtherSites();
    // A failed reload shows its error next to the write's result, which stays.
    await run(load);
  };

  const toggle = (key: string) => {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected(next);
  };
  const allVisibleSelected = rows.length > 0 && rows.every((r) => selected.has(r.key));

  const setEnabled = async (keys: string[], enabled: boolean) => {
    // The server flips only `enabled` on each instance's own entry.
    const go = async (hosts: string[]): Promise<void> => {
      const target = await confirm({
        title: `${enabled ? 'Enable' : 'Disable'} ${String(keys.length)} ${def.noun}(s)`,
        hosts,
        detail: <KeyList keys={keys} />,
        action: enabled ? 'Enable' : 'Disable',
      });
      if (!target) return;
      const r = await run(() => postJson<Results>(`/api/${kind}/set-enabled`, { keys, enabled, ...target }));
      await afterWrite(enabled ? 'Enable' : 'Disable', r, (retry) => {
        void go(retry);
      });
    };
    await go(instances.map((i) => i.name));
  };

  return (
    <>
      <header className="page-head">
        <h1>{def.title}</h1>
        <div className="row gap">
          <button type="button" className="primary" onClick={() => { setEditing('new'); }}>
            Add {def.noun}
          </button>
          <button type="button" onClick={() => void run(load)} disabled={busy}>
            Refresh
          </button>
        </div>
      </header>
      <ErrorBox error={error} />
      {matrix && <InstanceErrors errors={matrix.errors} />}
      {results && (
        <ResultsPanel
          title={results.title}
          results={results.results}
          onRetryFailed={results.retry}
          onClose={() => { setResults(null); }}
        />
      )}
      {offerGravity && <GravityRunner onClose={() => { setOfferGravity(false); }} />}

      <div className="toolbar">
        <input
          type="search"
          placeholder={`Search ${def.noun}s or comments`}
          value={search}
          onChange={(e) => { setSearch(e.target.value); }}
        />
        {def.typeOptions && (
          <select value={typeFilter} onChange={(e) => { setTypeFilter(e.target.value); }} aria-label="Type">
            <option value="">All types</option>
            {def.typeOptions.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        )}
        <label>
          <input type="checkbox" checked={onlyDiff} onChange={(e) => { setOnlyDiff(e.target.checked); }} /> Only differences (
          {diffCount})
        </label>
        <span className="spacer" />
        {selected.size > 0 && (
          <div className="row gap">
            <span className="muted">{selected.size} selected</span>
            <button type="button" onClick={() => { setSyncKeys([...selected]); }}>Sync…</button>
            {def.hasEnabled && (
              <>
                <button type="button" onClick={() => void setEnabled([...selected], true)}>Enable</button>
                <button type="button" onClick={() => void setEnabled([...selected], false)}>Disable</button>
              </>
            )}
            <button type="button" className="danger" onClick={() => { setDeleteKeys([...selected]); }}>
              Delete…
            </button>
          </div>
        )}
      </div>

      <div className="table-wrap">
        <table className="matrix">
          <thead>
            <tr>
              <th className="check">
                <input
                  type="checkbox"
                  aria-label="Select all"
                  checked={allVisibleSelected}
                  onChange={() => { setSelected(allVisibleSelected ? new Set() : new Set(rows.map((r) => r.key))); }}
                />
              </th>
              <th>{def.primary}</th>
              {def.typeField && <th>type</th>}
              <th>comment</th>
              {def.hasGroups && <th>groups</th>}
              {instances.map((i) => (
                <th key={i.name} className="inst">
                  {i.name}
                </th>
              ))}
              <th>status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const e = firstEntry(r);
              return (
                <tr key={r.key} className={r.status}>
                  <td className="check">
                    <input type="checkbox" checked={selected.has(r.key)} onChange={() => { toggle(r.key); }} aria-label={`Select ${r.key}`} />
                  </td>
                  <td className="mono wrap-any">{String(e?.[def.primary] ?? r.key)}</td>
                  {def.typeField && (
                    <td>
                      <span className={`tag ${String(e?.[def.typeField])}`}>{String(e?.[def.typeField] ?? '')}</span>
                      {def.kindField && e?.[def.kindField] === 'regex' && <span className="tag">regex</span>}
                    </td>
                  )}
                  <td className="muted">{e?.comment ?? ''}</td>
                  {def.hasGroups && <td className="small">{(e?.groups ?? []).join(', ')}</td>}
                  {instances.map((i) => (
                    <td key={i.name} className="inst">
                      <Cell entry={own(r.entries, i.name) ?? null} row={r} def={def} />
                    </td>
                  ))}
                  <td>
                    <StatusBadge status={r.status} />
                    {r.differingFields.length > 0 && <div className="tiny muted">{r.differingFields.join(', ')}</div>}
                  </td>
                  <td className="actions">
                    {r.status !== 'same' && (
                      <button type="button" className="small" onClick={() => { setSyncKeys([r.key]); }}>
                        Sync
                      </button>
                    )}
                    <button type="button"
                      className="small"
                      onClick={() => {
                        if (e) setEditing({ entry: e, key: r.key });
                      }}
                    >
                      Edit
                    </button>
                  </td>
                </tr>
              );
            })}
            {matrix && rows.length === 0 && (
              <tr>
                <td colSpan={8 + instances.length} className="muted center">
                  {matrix.rows.length === 0 ? `No ${def.noun}s yet.` : 'Nothing matches the filter.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {editing && (
        <EntryForm
          kind={kind}
          initial={editing === 'new' ? null : editing.entry}
          initialKey={editing === 'new' ? null : editing.key}
          onClose={() => { setEditing(null); }}
          onDone={async (r) => {
            setEditing(null);
            await afterWrite(editing === 'new' ? `Add ${def.noun}` : `Update ${def.noun}`, r);
          }}
        />
      )}
      {syncKeys && matrix && (
        <SyncDialog
          kind={kind}
          keys={syncKeys}
          matrix={matrix}
          onClose={() => { setSyncKeys(null); }}
          onDone={async (r) => {
            setSyncKeys(null);
            setSelected(new Set());
            await afterWrite('Sync', r);
          }}
        />
      )}
      {deleteKeys && (
        <DeleteDialog
          kind={kind}
          keys={deleteKeys}
          onClose={() => { setDeleteKeys(null); }}
          onDone={async (r) => {
            setDeleteKeys(null);
            setSelected(new Set());
            await afterWrite('Delete', r);
          }}
        />
      )}
    </>
  );
}

function Cell({ entry, row, def }: { entry: Entry | null; row: MatrixRow<Entry>; def: KindDef }) {
  if (!entry) return <span className="cell missing" title="Not present">✗</span>;
  const tip = [
    entry.comment ? `comment: ${entry.comment}` : 'no comment',
    def.hasGroups ? `groups: ${(entry.groups ?? []).join(', ') || '—'}` : '',
    def.hasEnabled ? (entry.enabled ? 'enabled' : 'disabled') : '',
  ]
    .filter(Boolean)
    .join('\n');
  const differs = row.status === 'differs';
  return (
    <span className={`cell ${differs ? 'differs' : 'ok'} ${def.hasEnabled && !entry.enabled ? 'off' : ''}`} title={tip}>
      {differs ? '≠' : '✓'}
      {def.hasEnabled && !entry.enabled && <small> off</small>}
    </span>
  );
}

function cleanEntry(kind: Kind, e: Entry): Entry {
  const pick = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, own(e, k)])) as Entry;
  switch (kind) {
    case 'domains':
      return pick(['domain', 'type', 'kind', 'comment', 'groups', 'enabled']);
    case 'lists':
      return pick(['address', 'type', 'comment', 'groups', 'enabled']);
    case 'groups':
      return pick(['name', 'comment', 'enabled']);
    case 'clients':
      return pick(['client', 'comment', 'groups']);
  }
}

function EntryForm({
  kind,
  initial,
  initialKey,
  onClose,
  onDone,
}: {
  kind: Kind;
  initial: Entry | null;
  initialKey: string | null;
  onClose: () => void;
  onDone: (r: Results | undefined) => Promise<void>;
}) {
  const def = defOf(kind);
  const [items, setItems] = useState(initial ? String(own(initial, def.primary) ?? '') : '');
  const itemsId = useId();
  const [type, setType] = useState(
    String((initial && def.typeField ? own(initial, def.typeField) : undefined) ?? def.typeOptions?.at(0) ?? '')
  );
  const [regex, setRegex] = useState(initial?.kind === 'regex');
  const [comment, setComment] = useState(initial?.comment ?? '');
  const [groups, setGroups] = useState((initial?.groups ?? ['Default']).join(', '));
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const targets = useTargets({ viewed: true });
  const confirm = useConfirmChange();
  const [createGroups, setCreateGroups] = useState(true);
  const { busy, error, run } = useBusy();
  // Editing can't change what identifies the entry unless the kind allows a rename.
  const keyLocked = Boolean(initial) && !def.renamable;
  const initialItem = initial ? String(own(initial, def.primary) ?? '') : '';
  const initialType = String((initial && def.typeField ? own(initial, def.typeField) : undefined) ?? '');
  const renamed =
    initial !== null &&
    (items.trim() !== initialItem ||
      (def.typeField !== undefined && type !== initialType) ||
      (def.kindField !== undefined && regex !== (initial.kind === 'regex')));

  const submit = async () => {
    const values = initial
      ? [items.trim()]
      : items
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
    const groupList = groups
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean);
    const entries = values.map((v) =>
      cleanEntry(kind, {
        [def.primary]: v,
        type,
        kind: regex ? 'regex' : 'exact',
        comment: comment.trim() || null,
        groups: groupList,
        enabled,
      })
    );
    const what = values.length === 1 ? String(values[0]) : `${String(values.length)} ${def.noun}s`;
    const target = await confirm({
      title: `${initial ? 'Change' : 'Add'} ${what}`,
      hosts: targets.names,
      detail: values.length > 1 && <KeyList keys={values} />,
      action: initial ? 'Change' : 'Add',
    });
    if (!target) return;
    const r = await run(() =>
      renamed && initialKey
        ? postJson<Results>(`/api/${kind}/rename`, { from: initialKey, entry: entries[0], ...target, createMissingGroups: createGroups })
        : postJson<Results>(`/api/${kind}/apply`, { entries, ...target, createMissingGroups: createGroups })
    );
    if (r) await onDone(r);
  };

  return (
    <Modal title={initial ? `Edit ${def.noun}` : `Add ${def.noun}${def.multiAdd ? 's' : ''}`} onClose={onClose}>
      <div className="form">
        <label htmlFor={itemsId}>{def.primary.charAt(0).toUpperCase() + def.primary.slice(1)}</label>
        {initial || !def.multiAdd ? (
          <input
            id={itemsId}
            value={items}
            onChange={(e) => {
              setItems(e.target.value);
            }}
            disabled={keyLocked}
            placeholder={def.placeholder}
          />
        ) : (
          <textarea
            id={itemsId}
            rows={5}
            value={items}
            onChange={(e) => {
              setItems(e.target.value);
            }}
            placeholder={def.placeholder}
          />
        )}
        {def.typeOptions && (
          <div className="row gap">
            <label>
              Type
              <select value={type} onChange={(e) => { setType(e.target.value); }} disabled={keyLocked}>
                {def.typeOptions.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            {def.kindField && (
              <label className="inline">
                <input type="checkbox" checked={regex} onChange={(e) => { setRegex(e.target.checked); }} disabled={keyLocked} />{' '}
                Regular expression
              </label>
            )}
          </div>
        )}
        <label>
          Comment
          <input value={comment} onChange={(e) => { setComment(e.target.value); }} />
        </label>
        {def.hasGroups && (
          <>
            <label>
              Groups (comma-separated names)
              <input value={groups} onChange={(e) => { setGroups(e.target.value); }} />
            </label>
            <label className="inline">
              <input type="checkbox" checked={createGroups} onChange={(e) => { setCreateGroups(e.target.checked); }} /> Create
              groups that don't exist on an instance
            </label>
          </>
        )}
        {def.hasEnabled && (
          <label className="inline">
            <input type="checkbox" checked={enabled} onChange={(e) => { setEnabled(e.target.checked); }} /> Enabled
          </label>
        )}
        <TargetPicker targets={targets} />
        {renamed && (
          <p className="muted small">
            Replaces <span className="mono">{initialItem}</span> on the selected instances.
          </p>
        )}
        <ErrorBox error={error} />
        <div className="row gap end">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="button" className="primary" disabled={busy || !items.trim() || targets.names.length === 0} onClick={() => void submit()}>
            {busy ? 'Applying…' : 'Apply'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function SyncDialog({
  kind,
  keys,
  matrix,
  onClose,
  onDone,
}: {
  kind: Kind;
  keys: string[];
  matrix: Matrix<Entry>;
  onClose: () => void;
  onDone: (r: Results | undefined) => Promise<void>;
}) {
  const instances = useInstances();
  const def = defOf(kind);
  const [source, setSource] = useState(instances[0]?.name ?? '');
  const targets = useTargets();
  const confirm = useConfirmChange();
  const { busy, error, run } = useBusy();
  const rows = matrix.rows.filter((r) => keys.includes(r.key));
  const targetNames = targets.names.filter((n) => n !== source);

  // Preview computed from the matrix: what each target will get.
  const plan = targetNames.map((t) => {
    let add = 0;
    let update = 0;
    let remove = 0;
    for (const r of rows) {
      const s = own(r.entries, source);
      const cur = own(r.entries, t);
      if (s && !cur) add++;
      else if (!s && cur) remove++;
      else if (s && cur && JSON.stringify(cleanEntry(kind, s)) !== JSON.stringify(cleanEntry(kind, cur))) update++;
    }
    return { t, add, update, remove };
  });

  const sync = async () => {
    const removes = plan.reduce((n, p) => n + p.remove, 0);
    const target = await confirm({
      title: `Sync ${String(keys.length)} ${def.noun}(s)`,
      hosts: targetNames,
      from: source,
      detail: removes > 0 && <span className="warn-text">This deletes {removes} entries that {source} doesn&apos;t have.</span>,
      action: 'Sync now',
      danger: removes > 0,
    });
    if (!target) return;
    const r = await run(() => postJson<Results>(`/api/${kind}/sync`, { keys, source, ...target, createMissingGroups: true }));
    if (r) await onDone(r);
  };

  return (
    <Modal title={`Sync ${keys.length} ${def.noun}(s)`} onClose={onClose}>
      <div className="form">
        <p className="muted">
          Makes the other instances match the source for the selected {def.noun}s. Entries the source doesn't have are
          deleted from the targets.
        </p>
        <label>
          Source instance
          <select value={source} onChange={(e) => { setSource(e.target.value); }}>
            {instances.map((i) => (
              <option key={i.name}>{i.name}</option>
            ))}
          </select>
        </label>
        <TargetPicker targets={targets} label="Targets" exclude={source} />
        <table className="compact">
          <thead>
            <tr>
              <th>Target</th>
              <th className="num">Add</th>
              <th className="num">Update</th>
              <th className="num">Delete</th>
            </tr>
          </thead>
          <tbody>
            {plan.map((p) => (
              <tr key={p.t}>
                <td>{p.t}</td>
                <td className="num">{p.add}</td>
                <td className="num">{p.update}</td>
                <td className={`num ${p.remove ? 'warn-text' : ''}`}>{p.remove}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <ErrorBox error={error} />
        <div className="row gap end">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="button"
            className="primary"
            disabled={busy || targetNames.length === 0}
            onClick={() => void sync()}
          >
            {busy ? 'Syncing…' : 'Sync now'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function DeleteDialog({
  kind,
  keys,
  onClose,
  onDone,
}: {
  kind: Kind;
  keys: string[];
  onClose: () => void;
  onDone: (r: Results | undefined) => Promise<void>;
}) {
  const def = defOf(kind);
  const targets = useTargets({ viewed: true });
  const confirm = useConfirmChange();
  const { busy, error, run } = useBusy();
  const remove = async () => {
    const target = await confirm({
      title: `Delete ${String(keys.length)} ${def.noun}(s)`,
      hosts: targets.names,
      detail: <KeyList keys={keys} />,
      action: 'Delete',
      danger: true,
    });
    if (!target) return;
    const r = await run(() => postJson<Results>(`/api/${kind}/delete`, { keys, ...target }));
    if (r) await onDone(r);
  };
  return (
    <Modal title={`Delete ${keys.length} ${def.noun}(s)`} onClose={onClose}>
      <div className="form">
        <KeyList keys={keys} />
        <TargetPicker targets={targets} label="Delete from" />
        <ErrorBox error={error} />
        <div className="row gap end">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="button"
            className="danger"
            disabled={busy || targets.names.length === 0}
            onClick={() => void remove()}
          >
            {busy ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function KeyList({ keys }: { keys: string[] }) {
  return (
    <ul className="keylist mono">
      {keys.slice(0, 20).map((k) => (
        <li key={k}>{k}</li>
      ))}
      {keys.length > 20 && <li className="muted">…and {keys.length - 20} more</li>}
    </ul>
  );
}

export function GravityRunner({ onClose }: { onClose: () => void }) {
  const [lines, setLines] = useState<{ seq: number; instance: string; line: string; cls?: string }[]>([]);
  const [running, setRunning] = useState(false);
  const [started, setStarted] = useState(false);
  const targets = useTargets({ viewed: true });
  const confirm = useConfirmChange();
  const { error, run } = useBusy();

  const start = async () => {
    const target = await confirm({ title: 'Update gravity', hosts: targets.names, action: 'Run gravity' });
    if (!target) return;
    setStarted(true);
    setRunning(true);
    setLines([]);
    await run(() =>
      postStream('/api/actions/gravity', { ...target }, (obj) => {
        const o = obj as { instance: string; line?: string; done?: boolean; ok?: boolean; error?: string };
        setLines((prev) => [
          ...prev,
          o.done
            ? {
                seq: prev.length,
                instance: o.instance,
                line: o.ok ? '✓ finished' : `✗ ${o.error ?? 'failed'}`,
                cls: o.ok ? 'ok' : 'bad',
              }
            : { seq: prev.length, instance: o.instance, line: o.line ?? '' },
        ]);
      })
    );
    setRunning(false);
  };

  return (
    <div className="card gravity">
      <div className="row between">
        <strong>Update gravity</strong>
        <button type="button" className="link" onClick={onClose} disabled={running} aria-label="Close">
          ✕
        </button>
      </div>
      {!started && (
        <>
          <p className="muted small">
            Adlist changes take effect after gravity is rebuilt. Instances are updated one at a time.
          </p>
          <div className="row gap">
            <TargetPicker targets={targets} label="Instances" />
            <button type="button" className="primary" onClick={() => void start()} disabled={targets.names.length === 0}>
              Run gravity
            </button>
          </div>
        </>
      )}
      <ErrorBox error={error} />
      {started && (
        <pre className="log">
          {lines.map((l) => (
            <div key={l.seq} className={l.cls}>
              <b>[{l.instance}]</b> {l.line}
            </div>
          ))}
          {running && <div className="muted">…</div>}
        </pre>
      )}
    </div>
  );
}
