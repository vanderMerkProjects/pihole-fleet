// Which Pi-holes a change goes to: choosing them, and confirming them by name
// before anything is sent.

import { createContext, type ReactNode, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { type FleetView, type Instance, type Site, useFleet, useInstances, useViewedInstances } from './instances';

interface HostGroup {
  site: Site | null;
  hosts: string[];
}

// The given instances by site, in the usual order; those without a site last.
function bySite(fleet: FleetView, names: string[]): HostGroup[] {
  const of = (site: string | null) => fleet.instances.filter((i) => i.site === site && names.includes(i.name)).map((i) => i.name);
  return [...fleet.sites.map((site) => ({ site, hosts: of(site.id) })), { site: null, hosts: of(null) }].filter((g) => g.hosts.length > 0);
}

// Whether the instances are of more than one site, as the server counts it.
function spansSites(fleet: FleetView, names: string[]): boolean {
  const groups = bySite(fleet, names);
  return groups.length > 1 || (groups[0]?.site === null && groups[0].hosts.length > 1);
}

// Checkboxes for instances, grouped by site when there are several.
export function HostChecks({
  instances,
  selected,
  onChange,
  label,
}: {
  instances: Instance[];
  selected: string[];
  onChange: (names: string[]) => void;
  label: string;
}) {
  const fleet = useFleet();
  const names = instances.map((i) => i.name);
  const groups = bySite(fleet, names);
  const set = (hosts: string[], on: boolean) => {
    onChange(names.filter((n) => (hosts.includes(n) ? on : selected.includes(n))));
  };
  const host = (name: string) => (
    <label key={name}>
      <input type="checkbox" checked={selected.includes(name)} onChange={(e) => { set([name], e.target.checked); }} />
      {name}
    </label>
  );
  return (
    <fieldset className={`picker ${groups.length > 1 ? 'by-site' : ''}`}>
      <legend>{label}</legend>
      {groups.length > 1
        ? groups.map((g) => (
            <div key={g.site?.id ?? ''} className="picker-site">
              <SiteCheck name={g.site?.name ?? 'No site'} hosts={g.hosts} selected={selected} onChange={set} />
              {g.hosts.map(host)}
            </div>
          ))
        : names.map(host)}
      {selected.length === 0 && <span className="warn-text small">Select at least one instance.</span>}
    </fieldset>
  );
}

function SiteCheck({ name, hosts, selected, onChange }: { name: string; hosts: string[]; selected: string[]; onChange: (hosts: string[], on: boolean) => void }) {
  const box = useRef<HTMLInputElement>(null);
  const on = hosts.filter((h) => selected.includes(h)).length;
  useEffect(() => {
    if (box.current) box.current.indeterminate = on > 0 && on < hosts.length;
  }, [on, hosts.length]);
  return (
    <label className="picker-site-name">
      <input ref={box} type="checkbox" checked={on === hosts.length} onChange={() => { onChange(hosts, on < hosts.length); }} />
      {name}
    </label>
  );
}

export interface Targets {
  instances: Instance[];
  names: string[];
  set: (names: string[]) => void;
}

// The instances a change goes to. With one site in view its instances start
// out selected (or `preset`); with several nothing does, so a change never
// reaches a site by default. `viewed`: choose from every site in view, not
// only the one this part of the page is about.
export function useTargets({ viewed = false, preset }: { viewed?: boolean; preset?: string[] } = {}): Targets {
  const { selected } = useFleet();
  const scoped = useInstances();
  const all = useViewedInstances();
  const instances = viewed ? all : scoped;
  const view = selected.join(',');
  const [chosen, setChosen] = useState<string[] | null>(null);
  // Showing other sites starts the choice over, also when going back.
  const [chosenIn, setChosenIn] = useState(view);
  if (chosenIn !== view) {
    setChosenIn(view);
    setChosen(null);
  }
  const wanted = chosenIn === view && chosen ? chosen : selected.length > 1 ? [] : (preset ?? instances.map((i) => i.name));
  return { instances, names: instances.map((i) => i.name).filter((n) => wanted.includes(n)), set: setChosen };
}

export function TargetPicker({ targets, label = 'Apply to', exclude }: { targets: Targets; label?: string; exclude?: string }) {
  return (
    <HostChecks
      instances={targets.instances.filter((i) => i.name !== exclude)}
      selected={targets.names.filter((n) => n !== exclude)}
      onChange={targets.set}
      label={label}
    />
  );
}

// The Pi-holes about to be changed, by name. More than one site stands out.
export function HostList({ hosts, from }: { hosts: string[]; from?: string | null }) {
  const fleet = useFleet();
  const groups = bySite(fleet, hosts);
  const sites = fleet.sites.length > 1;
  const several = spansSites(fleet, hosts);
  const source = from ? bySite(fleet, [from])[0] : undefined;
  const crosses = !several && from != null && spansSites(fleet, [...hosts, from]);
  return (
    <div className={`host-list ${several || crosses ? 'several' : ''}`}>
      {several && <div className="host-list-warning">{groups.length > 1 ? `This changes Pi-holes of ${String(groups.length)} sites` : 'These Pi-holes are in no site yet'}</div>}
      {crosses && <div className="host-list-warning">This copies from one site to another</div>}
      {from && (
        <div>
          From <b>{from}</b>
          {sites && source?.site && ` (${source.site.name})`} to:
        </div>
      )}
      {groups.map((g) => (
        <div key={g.site?.id ?? ''}>
          {sites && <div className="host-list-site">{g.site?.name ?? 'No site'}</div>}
          <ul>
            {g.hosts.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

interface Change {
  // What happens, as a heading: "Delete 3 domains".
  title: string;
  hosts: string[];
  // The instance the change copies from. Null: one that is no longer here.
  from?: string | null;
  detail?: ReactNode;
  // The button that does it.
  action: string;
  danger?: boolean;
}

// What a confirmed change sends along with its own fields.
export interface ConfirmedTargets {
  instances: string[];
  crossSite: boolean;
}

type Ask = (change: Change) => Promise<boolean>;
const ConfirmContext = createContext<Ask>(() => Promise.resolve(false));

export function useCrossSite(): (hosts: string[], from?: string | null) => boolean {
  const fleet = useFleet();
  return useCallback(
    // The site of an instance that is gone is unknown.
    (hosts, from) => (from === null ? fleet.sites.length > 1 || fleet.instances.some((i) => i.site === null) : spansSites(fleet, from === undefined ? hosts : [...hosts, from])),
    [fleet]
  );
}

// Asks before a change, naming every Pi-hole it goes to. Answers with the
// targets to send, always spelled out; null when cancelled.
export function useConfirmChange(): (change: Change) => Promise<ConfirmedTargets | null> {
  const ask = useContext(ConfirmContext);
  const crossSite = useCrossSite();
  return useCallback(
    async (change) => ((await ask(change)) ? { instances: change.hosts, crossSite: crossSite(change.hosts, change.from) } : null),
    [ask, crossSite]
  );
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<{ change: Change; answer: (ok: boolean) => void } | null>(null);
  const ask = useCallback<Ask>(
    (change) =>
      new Promise((resolve) => {
        setOpen({
          change,
          answer: (ok) => {
            setOpen(null);
            resolve(ok);
          },
        });
      }),
    []
  );
  return (
    <ConfirmContext.Provider value={ask}>
      {children}
      {open && <ConfirmDialog change={open.change} onAnswer={open.answer} />}
    </ConfirmContext.Provider>
  );
}

function ConfirmDialog({ change, onAnswer }: { change: Change; onAnswer: (ok: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // Modal: it lies over an open form and keeps focus and clicks to itself.
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="modal confirm"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onAnswer(false);
      }}
      // Escape closes this question, not the form behind it.
      onKeyDown={(e) => { e.stopPropagation(); }}
    >
      <div className="form">
        <h2 id={titleId}>{change.title}</h2>
        <strong>You're about to do this on {change.hosts.length === 1 ? 'this Pi-hole' : 'these Pi-holes'}:</strong>
        <HostList hosts={change.hosts} from={change.from} />
        {change.detail && <div className="small">{change.detail}</div>}
        <div className="row gap end">
          <button type="button" onClick={() => { onAnswer(false); }}>Cancel</button>
          <button type="button" className={change.danger ? 'danger' : 'primary'} onClick={() => { onAnswer(true); }}>
            {change.action}
          </button>
        </div>
      </div>
    </dialog>
  );
}
