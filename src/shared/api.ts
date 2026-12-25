// API tokens: what each scope allows, shared by the server (token checks,
// OpenAPI document) and the API tokens page.

export const API_SCOPES = ['read', 'blocking', 'entries', 'settings', 'maintenance', 'sync', 'backups', 'sites'] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export interface ApiScopeInfo {
  scope: ApiScope;
  label: string;
  description: string;
}

export const API_SCOPE_INFO: readonly ApiScopeInfo[] = [
  {
    scope: 'read',
    label: 'Read',
    description: 'Status, stats, diagnosis messages, system information, DHCP leases, network devices and interfaces, the query log, Pi-hole log files, lists, list search, local DNS, the settings diff, sync jobs, backups list, Unbound and dnsdist stats, activity.',
  },
  { scope: 'blocking', label: 'Blocking', description: 'Turn blocking on or off, with an optional timer.' },
  { scope: 'entries', label: 'Lists and local DNS', description: 'Add, change, enable, delete and sync allow/deny entries, adlists, groups, clients and local DNS records.' },
  { scope: 'settings', label: 'Settings', description: 'Apply Pi-hole setting changes across instances.' },
  { scope: 'maintenance', label: 'Maintenance', description: 'Restart DNS, update gravity, flush the DNS log and network table, delete DHCP leases and network devices, and dismiss diagnosis messages.' },
  {
    scope: 'sync',
    label: 'Sync jobs',
    description: 'Create, change, delete and run sync jobs. A job can copy lists and settings between Pi-holes, so this is write access.',
  },
  {
    scope: 'backups',
    label: 'Backups',
    description:
      'Run, download, restore and delete backups, and download Teleporter exports. Exports and backups hold Pi-hole secrets, and a restore overwrites the configuration of a Pi-hole.',
  },
  {
    scope: 'sites',
    label: 'Sites',
    description: 'Add, rename and remove sites, move Pi-holes between them, and choose the default site. Only for tokens that may use all sites.',
  },
];

// Tokens start with this, so a token is recognised on sight (and by secret scanners).
export const API_TOKEN_PREFIX = 'pft_';

export interface ApiTokenView {
  name: string;
  // To send with a change, which is refused when the token changed since.
  revision: string;
  scopes: ApiScope[];
  source: 'env' | 'app';
  // ISO times; null when not known (config file tokens) or never.
  created: string | null;
  createdBy: string | null;
  expires: string | null;
  expired: boolean;
  // Site ids it may use; null when made before there were several sites (it
  // then has the original site).
  sites: 'all' | string[] | null;
  // Since the app started.
  lastUsed: string | null;
}

export interface ApiTokenSettingsView {
  tokens: ApiTokenView[];
  warnings: string[];
}

export interface ApiTokenInput {
  name: string;
  scopes: ApiScope[];
  // Days until it stops working; null = never.
  expiresInDays: number | null;
  // Required once there are several sites.
  sites?: 'all' | string[] | undefined;
}

export interface TokenAccess {
  scopes: ApiScope[];
  // 'all' includes sites added later.
  sites: 'all' | string[];
}

// A change of a token; its value and end date stay.
export interface ApiTokenUpdate {
  // Of the token as it was shown.
  revision: string;
  name: string;
  scopes: ApiScope[];
  // Left out: as they are.
  sites?: 'all' | string[] | undefined;
  // The added access the user agreed to. Anything added beyond it is refused.
  confirmed?: TokenAccess | undefined;
}

// What `after` allows that `before` doesn't; null when nothing.
export function addedAccess(before: TokenAccess, after: TokenAccess): TokenAccess | null {
  const scopes = after.scopes.filter((s) => !before.scopes.includes(s));
  const had = before.sites;
  const sites = had === 'all' ? [] : after.sites === 'all' ? 'all' : after.sites.filter((s) => !had.includes(s));
  return scopes.length || sites.length ? { scopes, sites } : null;
}

// The token itself, shown once.
export interface ApiTokenCreated {
  name: string;
  token: string;
}
