import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ScopeContext, useFleet } from './instances';

const count = (n: number) => `${String(n)} Pi-hole${n === 1 ? '' : 's'}`;

// Which sites the pages show, always in view. Only there once there is
// something to choose.
export function SiteBar({ onSelect, managed }: { onSelect: (ids: string[]) => void; managed: boolean }) {
  const { sites, instances, selected } = useFleet();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !box.current?.contains(e.target)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const unassigned = instances.filter((i) => i.site === null).map((i) => i.name);
  if (sites.length < 2 && !unassigned.length) return null;
  const shown = sites.filter((s) => selected.includes(s.id));
  const toggle = (id: string) => {
    onSelect(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  };
  return (
    <div className={`site-bar ${shown.length > 1 ? 'several' : ''}`} ref={box}>
      <button ref={button} type="button" aria-expanded={open} aria-controls="site-menu" onClick={() => { setOpen(!open); }}>
        {shown.length > 1 ? 'Sites' : 'Site'}: <b>{shown.map((s) => s.name).join(' + ')}</b> <span aria-hidden="true">▾</span>
      </button>
      <span className="muted small">{shown.flatMap((s) => s.instances).join(', ') || 'No Pi-holes'}</span>
      {open && (
        <fieldset id="site-menu" className="site-menu">
          <legend className="sr-only">Sites to show</legend>
          {sites.map((s) => {
            const on = selected.includes(s.id);
            return (
              <div key={s.id} className="row between">
                <label className="inline">
                  {/* At least one site is always shown. */}
                  <input type="checkbox" checked={on} disabled={on && shown.length === 1} onChange={() => { toggle(s.id); }} />
                  {s.name} <span className="muted small">{count(s.instances.length)}</span>
                </label>
                <button type="button" className="small" onClick={() => { onSelect([s.id]); setOpen(false); }}>
                  Only this
                </button>
              </div>
            );
          })}
          {unassigned.length > 0 && (
            <p className="warn-text small">
              Not in a site, so not shown: {unassigned.join(', ')}.{' '}
              {managed ? <Link to="/instances" onClick={() => { setOpen(false); }}>Choose their site</Link> : 'Give them one in the config file.'}
            </p>
          )}
        </fieldset>
      )}
    </div>
  );
}

// A part of the page about these sites. Keyed by them, so a selection,
// filter or open dialog never carries over to another site.
function Scope({ ids, children }: { ids: string[]; children: ReactNode }) {
  const key = ids.join(',');
  const scope = useMemo(() => key.split(',').filter(Boolean), [key]);
  return <ScopeContext.Provider value={scope}>{children}</ScopeContext.Provider>;
}

const NoPiholes = ({ names }: { names: string[] }) => (
  <div className="card muted">
    {names.join(', ')} {names.length === 1 ? 'has' : 'have'} no Pi-holes yet.
  </div>
);

// One page for all chosen sites together. `evenEmpty`: a page that also has
// something to show while none of them has a Pi-hole.
export function AllSites({ children, evenEmpty = false }: { children: ReactNode; evenEmpty?: boolean }) {
  const { sites, selected } = useFleet();
  const shown = sites.filter((s) => selected.includes(s.id));
  if (!evenEmpty && shown.length > 0 && shown.every((s) => s.instances.length === 0)) return <NoPiholes names={shown.map((s) => s.name)} />;
  return <Scope key={selected.join(',')} ids={selected}>{children}</Scope>;
}

// The page once per chosen site, so nothing is compared or added up between
// sites. `compares`: a page that compares instances shows them side by side
// when that is on for sites too.
export function PerSite({ children, compares = false }: { children: ReactNode; compares?: boolean }) {
  const { sites, selected, compareAcross } = useFleet();
  const shown = sites.filter((s) => selected.includes(s.id));
  if (compares && compareAcross) return <AllSites>{children}</AllSites>;
  return shown.map((s) => (
    <section key={s.id} className={shown.length > 1 ? 'site-section' : 'site-only'} aria-label={s.name}>
      {shown.length > 1 && <div className="site-name">{s.name}</div>}
      {s.instances.length > 0 ? (
        <Scope ids={[s.id]}>{children}</Scope>
      ) : (
        <NoPiholes names={[s.name]} />
      )}
    </section>
  ));
}
