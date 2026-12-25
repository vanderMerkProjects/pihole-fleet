import { useEffect, useRef, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { REPO_URL } from '../shared/repo.js';
import type { MeResponse, VersionView } from '../shared/types.js';
import { getJson } from './api';
import { Logo } from './components';
import { Icon, type IconName } from './icons';

interface Item {
  to: string;
  label: string;
  icon: IconName;
}
interface Group {
  title: string | null;
  items: Item[];
}

function groups(hasCompanions: boolean, managed: boolean): Group[] {
  return [
    {
      title: null,
      items: [
        { to: '/', label: 'Dashboard', icon: 'dashboard' },
        { to: '/queries', label: 'Query log', icon: 'queries' },
        ...(hasCompanions ? [{ to: '/companions', label: 'Unbound & dnsdist', icon: 'resolver' } as const] : []),
      ],
    },
    {
      title: 'Blocking',
      items: [
        { to: '/domains', label: 'Allow / deny', icon: 'shield' },
        { to: '/lists', label: 'Adlists', icon: 'list' },
        { to: '/search', label: 'Search lists', icon: 'search' },
        { to: '/groups', label: 'Groups', icon: 'groups' },
        { to: '/clients', label: 'Clients', icon: 'clients' },
      ],
    },
    {
      title: 'DNS & network',
      items: [
        { to: '/dns', label: 'Local DNS', icon: 'dns' },
        { to: '/dhcp-leases', label: 'DHCP leases', icon: 'address' },
        { to: '/network', label: 'Network', icon: 'network' },
        { to: '/interfaces', label: 'Interfaces', icon: 'plug' },
      ],
    },
    {
      title: 'Manage',
      items: [
        { to: '/sync', label: 'Sync jobs', icon: 'sync' },
        { to: '/backups', label: 'Backups', icon: 'archive' },
        { to: '/settings', label: 'Pi-hole settings', icon: 'settings' },
        { to: '/tools', label: 'Tools & backups', icon: 'tools' },
      ],
    },
    {
      title: 'Health',
      items: [
        { to: '/system', label: 'System', icon: 'chip' },
        { to: '/messages', label: 'Diagnosis messages', icon: 'bell' },
        { to: '/logs', label: 'Tail log files', icon: 'file' },
        { to: '/activity', label: 'Activity', icon: 'clock' },
      ],
    },
    {
      title: 'Pi-hole Fleet',
      items: [
        ...(managed
          ? ([
              { to: '/instances', label: 'Pi-hole instances', icon: 'server' },
              { to: '/signin', label: 'Sign-in', icon: 'lock' },
              { to: '/backup-settings', label: 'Backup settings', icon: 'archive' },
              { to: '/companion-settings', label: 'Unbound & dnsdist settings', icon: 'gauge' },
              { to: '/api-tokens', label: 'API tokens', icon: 'key' },
            ] as const)
          : []),
        { to: '/api-docs', label: 'API docs', icon: 'code' },
      ],
    },
  ];
}

// Above this the menu is always in view (as in styles.css).
const WIDE = '(min-width: 901px)';

export function Sidebar({
  me,
  hasCompanions,
  open,
  setOpen,
  onLogout,
}: {
  me: MeResponse;
  hasCompanions: boolean;
  // Only on small screens, where the menu is a drawer.
  open: boolean;
  setOpen: (open: boolean) => void;
  onLogout: () => void;
}) {
  const { pathname } = useLocation();
  const opener = useRef<HTMLButtonElement>(null);
  const closer = useRef<HTMLButtonElement>(null);

  const nav = useRef<HTMLElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: on every change of page
  useEffect(() => {
    setOpen(false);
    // The menu can be longer than the screen.
    nav.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  }, [pathname, setOpen]);

  useEffect(() => {
    if (!open) return;
    closer.current?.focus();
    const back = opener.current;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const wide = window.matchMedia(WIDE);
    const resized = () => {
      if (wide.matches) setOpen(false);
    };
    document.addEventListener('keydown', key);
    wide.addEventListener('change', resized);
    return () => {
      document.removeEventListener('keydown', key);
      wide.removeEventListener('change', resized);
      back?.focus();
    };
  }, [open, setOpen]);

  return (
    <>
      <header className="topbar" inert={open}>
        <button ref={opener} type="button" className="icon-button" aria-label="Menu" aria-expanded={open} aria-controls="menu" onClick={() => { setOpen(true); }}>
          <Icon name="menu" />
        </button>
        <Logo size={24} />
        <span>Pi-hole Fleet</span>
      </header>
      {open && <button type="button" className="drawer-backdrop" aria-label="Close menu" tabIndex={-1} onClick={() => { setOpen(false); }} />}
      <aside id="menu" className={`sidebar ${open ? 'open' : ''}`}>
        <div className="brand">
          <Logo size={26} />
          <span>Pi-hole Fleet</span>
          <button ref={closer} type="button" className="icon-button drawer-close" aria-label="Close menu" onClick={() => { setOpen(false); }}>
            <Icon name="close" />
          </button>
        </div>
        <nav ref={nav} aria-label="Pages">
          {groups(hasCompanions, Boolean(me.managed)).map((g) => (
            <div key={g.title ?? ''} className="nav-group">
              {g.title && <div className="nav-section">{g.title}</div>}
              {g.items.map((i) => (
                <NavLink key={i.to} to={i.to} end={i.to === '/'} onClick={() => { setOpen(false); }}>
                  <Icon name={i.icon} />
                  <span>{i.label}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="who">
            <span title={`Signed in via ${me.method ?? ''}`}>{me.user}</span>
            {me.method !== 'cfaccess' && me.method !== 'none' && (
              <button type="button" className="icon-button" title="Sign out" aria-label="Sign out" onClick={onLogout}>
                <Icon name="logout" />
              </button>
            )}
          </div>
          <Version />
        </div>
      </aside>
    </>
  );
}

function Version() {
  const [v, setV] = useState<VersionView | null>(null);
  useEffect(() => {
    const load = () => {
      getJson<VersionView>('/api/version').then(setV, () => undefined);
    };
    load();
    const t = setInterval(load, 6 * 3600_000);
    return () => { clearInterval(t); };
  }, []);
  return (
    <div className="version">
      <a href={REPO_URL} target="_blank" rel="noreferrer">
        GitHub
      </a>
      {v && <span className="mono">{v.name ?? 'dev build'}</span>}
      {v?.state === 'current' && <span>up to date</span>}
      {v?.state === 'outdated' && (
        <a
          className="update"
          href={v.url}
          target="_blank"
          rel="noreferrer"
          title={v.behind ? `${String(v.behind)} commit${v.behind === 1 ? '' : 's'} behind. See what changed.` : 'See what is new'}
        >
          <span className="dot warn" />
          update available
        </a>
      )}
    </div>
  );
}
