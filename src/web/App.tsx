import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import type { MeResponse, SitesView } from '../shared/types.js';
import { fetchMe, getJson, postJson } from './api';
import { Logo } from './components';
import { FleetContext, type FleetView, type Instance } from './instances';
import { latestOnly } from './latest';
import { Activity } from './pages/Activity';
import { ApiDocs } from './pages/ApiDocs';
import { ApiTokens } from './pages/ApiTokens';
import { Companions } from './pages/Companions';
import { Dashboard } from './pages/Dashboard';
import { DhcpLeases } from './pages/DhcpLeases';
import { DnsRecords } from './pages/DnsRecords';
import { EntriesPage } from './pages/Entries';
import { Login } from './pages/Login';
import { Logs } from './pages/Logs';
import { Interfaces } from './pages/Interfaces';
import { Messages } from './pages/Messages';
import { Network } from './pages/Network';
import { QueryLog } from './pages/QueryLog';
import { SearchLists } from './pages/SearchLists';
import { Backups } from './pages/Backups';
import { BackupSettings } from './pages/BackupSettings';
import { CompanionSettings } from './pages/CompanionSettings';
import { InstancesAdmin } from './pages/InstancesAdmin';
import { Settings } from './pages/Settings';
import { Setup } from './pages/Setup';
import { SignIn } from './pages/SignIn';
import { Sync } from './pages/Sync';
import { System } from './pages/System';
import { Tools } from './pages/Tools';
import { sitesShown } from './siteChoice';
import { AllSites, PerSite, SiteBar } from './sites';
import { ConfirmProvider } from './targets';

type Features = { companions: boolean };

// A failed feature check keeps what was known and tries again a few times,
// so a passing hiccup doesn't hide a page until the next reload.
function retryFeatures(latest: () => boolean, set: (f: Features) => void, attempt = 1): void {
  if (attempt > 5) return;
  setTimeout(() => {
    if (!latest()) return;
    getJson<Features>('/api/features').then(
      (f) => {
        if (latest()) set(f);
      },
      () => {
        retryFeatures(latest, set, attempt + 1);
      }
    );
  }, 5000 * attempt);
}

// Pages that are not about the chosen sites: a sync job or an activity can
// involve any of them.
const ALL_PAGES = new Set(['/sync', '/activity']);

const NO_SITES: SitesView = { sites: [], unassigned: [], default: null, original: null, compareAcross: false };

const NO_METHODS: MeResponse = { authenticated: false, methods: { local: false, oidc: null, cfAccess: false } };

export function App() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [instances, setInstances] = useState<Instance[]>([]);
  const [sites, setSites] = useState<SitesView>(NO_SITES);
  // The sites to show, not kept between visits: each starts at the default site.
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  // Fleet pages only render once the instance list has loaded: without it,
  // an action with the default selection would mean "all instances" while
  // the user can't see which those are.
  const [inventoryLoaded, setInventoryLoaded] = useState(false);
  // Unbound/dnsdist endpoints are configured: show their page.
  const [hasCompanions, setHasCompanions] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();

  // The instance list is loaded separately from the session: a failure here
  // (e.g. a proxy hiccup) must not look like being signed out.
  // Only the newest request's answer counts; a session change (below) also
  // starts a new request generation, so an answer for the old session is
  // dropped even if it arrives after the new session's request.
  const [startInventory] = useState(latestOnly);
  const loadInventory = useCallback(async () => {
    const latest = startInventory();
    try {
      const [list, siteList, features] = await Promise.all([
        getJson<Instance[]>('/api/instances'),
        getJson<SitesView>('/api/sites'),
        getJson<Features>('/api/features').catch(() => null),
      ]);
      if (!latest()) return;
      setInstances(list);
      setSites(siteList);
      if (features) setHasCompanions(features.companions);
      else retryFeatures(latest, (f) => { setHasCompanions(f.companions); });
      setInventoryError(null);
      setInventoryLoaded(true);
    } catch (e) {
      if (latest()) setInventoryError(e instanceof Error ? e.message : String(e));
    }
  }, [startInventory]);

  // Who the loaded instance list belongs to. When the session ends or another
  // user signs in, the old list is dropped, so fleet pages stay hidden until
  // the new session's list has loaded.
  const sessionRef = useRef<string | null>(null);
  const refresh = useCallback(async () => {
    const m = await fetchMe();
    const session = m.authenticated ? `${m.method ?? ''}:${m.user ?? ''}` : null;
    if (session !== sessionRef.current) {
      sessionRef.current = session;
      startInventory(); // invalidates requests from the previous session
      setInstances([]);
      setSites(NO_SITES);
      setChosen(null);
      setHasCompanions(false);
      setInventoryLoaded(false);
      setInventoryError(null);
    }
    setMe(m);
    if (m.authenticated) await loadInventory();
  }, [loadInventory, startInventory]);

  useEffect(() => {
    refresh().catch(() => {
      setMe(NO_METHODS);
    });
    const onUnauthorized = () => {
      void refresh();
    };
    window.addEventListener('pf:unauthorized', onUnauthorized);
    return () => { window.removeEventListener('pf:unauthorized', onUnauthorized); };
  }, [refresh]);

  const fleet = useMemo<FleetView>(
    () => ({ instances, sites: sites.sites, original: sites.original, compareAcross: sites.compareAcross, selected: sitesShown(sites, chosen) }),
    [instances, sites, chosen]
  );

  if (!me) return <div className="splash">Loading…</div>;

  if (me.setupRequired) {
    return (
      <Routes>
        <Route path="/setup" element={<Setup onDone={() => {
              void refresh().then(() => {
                navigate('/');
              });
            }} />} />
        <Route path="*" element={<Navigate to="/setup" replace />} />
      </Routes>
    );
  }

  if (!me.authenticated) {
    return (
      <Routes>
        <Route path="/login" element={<Login
              me={me}
              onLoggedIn={() => {
                void refresh().then(() => {
                  navigate('/');
                });
              }}
            />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    );
  }

  // The admin pages work without any instance (that is where they are added).
  const adminPage =
    (Boolean(me.managed) && ['/instances', '/signin', '/backup-settings', '/companion-settings', '/api-tokens'].includes(location.pathname)) ||
    location.pathname === '/api-docs';

  const logout = async () => {
    await postJson('/auth/logout', {});
    await refresh();
    navigate('/login');
  };

  return (
    <FleetContext.Provider value={fleet}><ConfirmProvider>
      <div className="shell">
        <aside className="sidebar">
          <div className="brand">
            <Logo size={26} />
            <span>Pi-hole Fleet</span>
          </div>
          <nav>
            <NavLink to="/" end>
              Dashboard
            </NavLink>
            <NavLink to="/queries">Query log</NavLink>
            {hasCompanions && <NavLink to="/companions">Unbound &amp; dnsdist</NavLink>}
            <div className="nav-section">Lists</div>
            <NavLink to="/domains">Allow / deny</NavLink>
            <NavLink to="/lists">Adlists</NavLink>
            <NavLink to="/groups">Groups</NavLink>
            <NavLink to="/clients">Clients</NavLink>
            <NavLink to="/dns">Local DNS</NavLink>
            <NavLink to="/search">Search lists</NavLink>
            <div className="nav-section">System</div>
            <NavLink to="/sync">Sync jobs</NavLink>
            <NavLink to="/backups">Backups</NavLink>
            <NavLink to="/settings">Pi-hole settings</NavLink>
            <NavLink to="/system">System</NavLink>
            <NavLink to="/dhcp-leases">DHCP leases</NavLink>
            <NavLink to="/tools">Tools &amp; backups</NavLink>
            <NavLink to="/messages">Diagnosis messages</NavLink>
            <NavLink to="/logs">Tail log files</NavLink>
            <NavLink to="/network">Network</NavLink>
            <NavLink to="/interfaces">Interfaces</NavLink>
            <NavLink to="/activity">Activity</NavLink>
            <NavLink to="/api-docs">API docs</NavLink>
            {me.managed && (
              <>
                <div className="nav-section">Admin</div>
                <NavLink to="/instances">Pi-hole instances</NavLink>
                <NavLink to="/signin">Sign-in</NavLink>
                <NavLink to="/backup-settings">Backup settings</NavLink>
                <NavLink to="/companion-settings">Unbound &amp; dnsdist settings</NavLink>
                <NavLink to="/api-tokens">API tokens</NavLink>
              </>
            )}
          </nav>
          <div className="who">
            <span title={`Signed in via ${me.method ?? ''}`}>{me.user}</span>
            {me.method !== 'cfaccess' && me.method !== 'none' && (
              <button type="button" className="link" onClick={() => void logout()}>
                Sign out
              </button>
            )}
          </div>
        </aside>
        <main className="content">
          {inventoryError && (
            <div className="error-box row between">
              <span>Could not load the Pi-hole instances: {inventoryError}</span>
              <button type="button" onClick={() => void loadInventory()}>
                Retry
              </button>
            </div>
          )}
          {inventoryLoaded && instances.length > 0 && !adminPage && !ALL_PAGES.has(location.pathname) && (
            <SiteBar onSelect={setChosen} managed={Boolean(me.managed)} />
          )}
          {!inventoryLoaded && !inventoryError && <div className="muted">Loading instances…</div>}
          {inventoryLoaded && instances.length === 0 && !adminPage && (
            <div className="card">
              No Pi-hole instances are set up yet.{' '}
              {me.managed ? <NavLink to="/instances">Add your Pi-holes</NavLink> : 'Add them with PIHOLE_INSTANCES or the config file.'}
            </div>
          )}
          <Routes>
            <Route path="/api-docs" element={<ApiDocs />} />
            <Route path="*" element={null} />
          </Routes>
          {me.managed && (
            <Routes>
              <Route path="/instances" element={<InstancesAdmin onChanged={loadInventory} />} />
              <Route path="/signin" element={<SignIn me={me} onChanged={refresh} />} />
              <Route path="/backup-settings" element={<BackupSettings />} />
              <Route path="/companion-settings" element={<CompanionSettings onChanged={loadInventory} />} />
              <Route path="/api-tokens" element={<ApiTokens />} />
              <Route path="*" element={null} />
            </Routes>
          )}
          {inventoryLoaded && instances.length > 0 && !adminPage && (
          <Routes>
            <Route path="/" element={<PerSite><Dashboard /></PerSite>} />
            <Route path="/queries" element={<AllSites><QueryLog /></AllSites>} />
            <Route path="/companions" element={<AllSites><Companions /></AllSites>} />
            {/* Keyed by kind so filters and selection reset when switching pages. */}
            <Route path="/domains" element={<PerSite key="domains" compares><EntriesPage key="domains" kind="domains" /></PerSite>} />
            <Route path="/lists" element={<PerSite key="lists" compares><EntriesPage key="lists" kind="lists" /></PerSite>} />
            <Route path="/groups" element={<PerSite key="groups" compares><EntriesPage key="groups" kind="groups" /></PerSite>} />
            <Route path="/clients" element={<PerSite key="clients" compares><EntriesPage key="clients" kind="clients" /></PerSite>} />
            <Route path="/dns" element={<PerSite compares><DnsRecords /></PerSite>} />
            <Route path="/search" element={<PerSite><SearchLists /></PerSite>} />
            <Route path="/settings/*" element={<PerSite compares><Settings /></PerSite>} />
            <Route path="/system" element={<PerSite><System /></PerSite>} />
            <Route path="/dhcp-leases" element={<PerSite><DhcpLeases /></PerSite>} />
            <Route path="/sync" element={<Sync />} />
            <Route path="/backups" element={<AllSites evenEmpty><Backups managed={Boolean(me.managed)} /></AllSites>} />
            <Route path="/tools" element={<AllSites><Tools /></AllSites>} />
            <Route path="/messages" element={<PerSite><Messages /></PerSite>} />
            <Route path="/logs" element={<AllSites><Logs /></AllSites>} />
            <Route path="/network" element={<PerSite><Network /></PerSite>} />
            <Route path="/interfaces" element={<PerSite><Interfaces /></PerSite>} />
            <Route path="/activity" element={<Activity />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          )}
        </main>
      </div>
    </ConfirmProvider></FleetContext.Provider>
  );
}
