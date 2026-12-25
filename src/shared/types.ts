// Types shared by the server and the web UI.

export type DomainType = 'allow' | 'deny';
export type DomainKind = 'exact' | 'regex';
export type ListType = 'block' | 'allow';

// Raw Pi-hole objects (subset of fields we use).
export interface PiDomain {
  id: number;
  domain: string;
  unicode?: string;
  type: DomainType;
  kind: DomainKind;
  comment: string | null;
  groups: number[];
  enabled: boolean;
  date_added?: number;
  date_modified?: number;
}

export interface PiList {
  id: number;
  address: string;
  type: ListType;
  comment: string | null;
  groups: number[];
  enabled: boolean;
  number?: number;
  invalid_domains?: number;
  status?: number;
  date_updated?: number;
  date_modified?: number;
}

export interface PiGroup {
  id: number;
  name: string;
  comment: string | null;
  enabled: boolean;
  date_modified?: number;
}

// One Pi-hole diagnosis message (Tools → Pi-hole diagnosis). `html` is Pi-hole's
// own markup for the same text: show it as text, never as HTML.
export interface PiMessage {
  id: number;
  // Unix time in seconds.
  timestamp: number;
  type: string;
  plain: string;
  html: string;
}

export interface DiagnosisMessage extends PiMessage {
  instance: string;
}

export interface DiagnosisMessages {
  instances: string[];
  // Newest first, all instances together.
  messages: DiagnosisMessage[];
  // Instances whose messages could not be read.
  errors: Record<string, string>;
}

// Pi-hole's log files, as on its Tools → Tail log files page.
export const LOG_FILES = ['dnsmasq', 'ftl', 'webserver'] as const;
export type LogFile = (typeof LOG_FILES)[number];

export interface PiLogLine {
  // Unix time in seconds, with fractions.
  timestamp: number;
  message: string;
  // FTL's own log has priorities (INFO, WARNING, …); the others have none.
  prio: string | null;
}

// One answer of Pi-hole's /api/logs/<file>.
export interface PiLog {
  lines: PiLogLine[];
  // The id of the next line to arrive.
  nextID: number;
  // FTL's process id; a new one means FTL restarted and its buffer started over.
  pid: number | null;
  // The file on the Pi-hole.
  file: string | null;
}

// Where a tail left off, to ask for the lines after it.
export interface LogCursor {
  nextID: number;
  pid: number | null;
}

export interface LogTail {
  lines: PiLogLine[];
  cursor: LogCursor;
  file: string | null;
  // FTL restarted since the cursor, so these lines start over from its new buffer.
  restarted: boolean;
  // Lines that left Pi-hole's buffer before they could be read.
  skipped: number;
}

// One device in Pi-hole's network table (Tools → Network). Times are Unix
// seconds; 0 means never.
export interface PiNetworkDevice {
  id: number;
  hwaddr: string;
  interface: string;
  macVendor: string;
  firstSeen: number;
  lastQuery: number;
  numQueries: number;
  // Most recently seen first, at most as many as were asked for.
  ips: { ip: string; name: string | null; lastSeen: number }[];
  // True when the device has more addresses than were asked for.
  ipsTruncated: boolean;
}

export interface NetworkDevice extends PiNetworkDevice {
  instance: string;
}

export interface NetworkDevices {
  instances: string[];
  // Most recently active first, all instances together.
  devices: NetworkDevice[];
  // Instances that have more devices than are shown.
  truncated: string[];
  // Instances whose network table could not be read.
  errors: Record<string, string>;
}

// FTL formats byte counters itself, e.g. { value: 970.1, unit: "k" }.
export interface PiByteCount {
  value: number;
  unit: string;
}

export interface PiInterfaceAddress {
  family: string;
  address: string;
  // This host's own address, when it differs from `address` (on a
  // point-to-point link `address` is the peer).
  local: string | null;
  prefixlen: number | null;
  // e.g. "private", "global (GUA)", "link-local (LL)"
  addressType: string | null;
  scope: string | null;
  flags: string[];
}

export interface PiInterfaceStats {
  rxBytes: PiByteCount | null;
  txBytes: PiByteCount | null;
  rxPackets: number | null;
  txPackets: number | null;
  rxErrors: number | null;
  txErrors: number | null;
  rxDropped: number | null;
  txDropped: number | null;
}

export interface PiInterface {
  name: string;
  // Operational state as Pi-hole reports it ("up", "down", "unknown", …).
  state: string | null;
  carrier: boolean | null;
  // Mbit/s; null when the link has no speed (virtual interfaces).
  speed: number | null;
  type: string | null;
  hwaddr: string | null;
  flags: string[];
  addresses: PiInterfaceAddress[];
  stats: PiInterfaceStats | null;
}

export interface PiGateway {
  family: string;
  interface: string | null;
  address: string | null;
  // This host's addresses on that interface, in the same family.
  local: string[];
}

export interface PiNetworkInfo {
  gateway: PiGateway[];
  interfaces: PiInterface[];
}

export interface NetworkInterfaces {
  instances: string[];
  hosts: ({ instance: string } & PiNetworkInfo)[];
  errors: Record<string, string>;
}

// One instance's answer to Pi-hole's Search Lists (GET /api/search/{domain}),
// with group ids as Pi-hole gives them.
export interface PiSearchDomain {
  id: number;
  domain: string;
  type: DomainType;
  kind: DomainKind;
  comment: string | null;
  enabled: boolean;
  groups: number[];
}

// A gravity entry that matched, with the adlist it comes from.
export interface PiSearchGravity {
  // The adlist's id.
  id: number;
  // The matching entry in that list.
  domain: string;
  address: string;
  type: ListType;
  comment: string | null;
  enabled: boolean;
  groups: number[];
}

export interface PiSearch {
  domains: PiSearchDomain[];
  gravity: PiSearchGravity[];
  // Matches Pi-hole found, which may be more than it returned (its limit
  // applies to each kind of match).
  total: number;
  // Rows Pi-hole returned.
  returned: number;
}

export interface ListSearchEntry {
  domain: string;
  type: DomainType;
  kind: DomainKind;
  comment: string | null;
  enabled: boolean;
  groups: string[];
}

export interface ListSearchList {
  address: string;
  type: ListType;
  comment: string | null;
  enabled: boolean;
  groups: string[];
  // The list's entries that matched.
  domains: string[];
}

export interface InstanceListSearch {
  instance: string;
  entries: ListSearchEntry[];
  lists: ListSearchList[];
  total: number;
  // Pi-hole left out matches beyond the limit.
  truncated: boolean;
}

export interface ListSearchResult {
  domain: string;
  partial: boolean;
  limit: number;
  // In fleet order; instances that failed are in errors instead.
  instances: InstanceListSearch[];
  errors: Record<string, string>;
}

export interface PiClient {
  id: number;
  client: string;
  name?: string | null;
  comment: string | null;
  groups: number[];
  date_modified?: number;
}

// Normalised entries: group ids replaced by sorted group names, so they can be
// compared across instances (ids differ per instance).
export interface DomainEntry {
  domain: string;
  type: DomainType;
  kind: DomainKind;
  comment: string | null;
  groups: string[];
  enabled: boolean;
  modified?: number; // Pi-hole date_modified, used by sync
}

export interface ListEntry {
  address: string;
  type: ListType;
  comment: string | null;
  groups: string[];
  enabled: boolean;
  number?: number;
  status?: number;
  modified?: number;
}

export interface GroupEntry {
  name: string;
  comment: string | null;
  enabled: boolean;
  modified?: number;
}

export interface ClientEntry {
  client: string;
  comment: string | null;
  groups: string[];
  modified?: number;
}

// Local DNS record (dns.hosts "IP host [host…]" or dns.cnameRecords "cname,target[,ttl]").
export interface DnsRecordEntry {
  key: string; // hostname / cname
  value: string; // IP / target[,ttl]
  raw: string; // the exact array item on that instance
}

export type RowStatus = 'same' | 'missing' | 'differs';

export interface MatrixRow<T> {
  key: string;
  status: RowStatus;
  // instance name → entry, or null when the instance doesn't have it
  entries: Record<string, T | null>;
  // field names whose values differ between instances that have the entry
  differingFields: string[];
}

export interface Matrix<T> {
  instances: string[];
  // instances that could not be read (unreachable / auth failure)
  errors: Record<string, string>;
  rows: MatrixRow<T>[];
}

export interface ConfigRow {
  path: string;
  topic: string;
  values: Record<string, unknown>; // instance → value (redacted for secrets)
  // for secrets: set on some instances and not on others (hashes are salted)
  differs: boolean;
  secret: boolean;
  ignored: boolean;
  restartsDns: boolean;
  // instances where the value is set by an environment variable (read-only via API)
  envLocked: string[];
  type?: string;
  description?: string;
  // Pi-hole's default (left out for secrets), an enum's values, and what
  // other settings allow, as Pi-hole describes it.
  default?: unknown;
  options?: ConfigOption[];
  allowed?: string;
}

export interface ConfigOption {
  value: string | number;
  description?: string;
}

export interface SettingsDiff {
  instances: string[];
  errors: Record<string, string>;
  rows: ConfigRow[];
  // Pi-hole's suggested upstream DNS providers (from the first instance read).
  dnsServers?: DnsServerSuggestion[];
}

export interface DnsServerSuggestion {
  name: string;
  v4: string[];
  v6: string[];
}

export type InstanceResult<T = unknown> =
  | { instance: string; ok: true; data: T }
  | { instance: string; ok: false; error: string; hint?: string | null; skipped?: boolean };

export interface WriteResponse<T = unknown> {
  results: InstanceResult<T>[];
}

export interface InstanceStatus {
  name: string;
  url: string;
  reachable: boolean;
  error?: string;
  blocking?: string;
  blockingTimer?: number | null;
  version?: string;
  gravityLastUpdate?: number | null;
  domainsBlocked?: number | null;
  messages?: number | null;
}

export interface CountItem {
  key: string;
  label: string;
  count: number;
  perInstance: Record<string, number>;
}

export interface HistoryPoint {
  timestamp: number;
  total: number;
  blocked: number;
  cached: number;
  forwarded: number;
  perInstance: Record<string, { total: number; blocked: number }>;
}

export interface CombinedStats {
  range: string;
  // per-instance depth the combined top lists were built from
  topDepth: number;
  instances: string[];
  errors: Record<string, string>;
  totals: {
    queries: number;
    blocked: number;
    percentBlocked: number;
    forwarded: number | null;
    cached: number | null;
    activeClients: number | null; // sum per instance — clients may be counted twice
    perInstance: Record<string, { queries: number; blocked: number; percentBlocked: number }>;
  };
  topDomains: CountItem[];
  topBlocked: CountItem[];
  topClients: CountItem[];
  upstreams: CountItem[];
  history: HistoryPoint[];
  clientActivity: ClientActivity;
  queryTypes: {
    // every query type, busiest first (zero counts included)
    types: CountItem[];
    // instances whose query types could not be read
    errors: Record<string, string>;
  };
}

export interface ClientActivityPoint {
  timestamp: number;
  // one count per entry of ClientActivity.clients, in that order
  counts: number[];
  // queries of all other clients
  others: number;
}

// Queries over time per client, combined across instances.
export interface ClientActivity {
  // the busiest clients, busiest first; count is their total in the range
  clients: CountItem[];
  // total queries of all other clients
  others: number;
  // slot length in seconds, or null for Pi-hole's own (live) slots
  step: number | null;
  history: ClientActivityPoint[];
  // instances whose client activity could not be read (their other stats can
  // still be included)
  errors: Record<string, string>;
}

export interface AuditEntry {
  id: number;
  time: string;
  user: string;
  action: string;
  detail: string;
  results: { instance: string; ok: boolean; error?: string }[];
  // Instances the change copied from, when they were not changed themselves.
  sources?: string[];
}

export interface MeResponse {
  authenticated: boolean;
  user?: string;
  method?: 'local' | 'oidc' | 'cfaccess' | 'none';
  csrfToken?: string;
  methods: { local: boolean; oidc: { label: string } | null; cfAccess: boolean };
  // First-run setup is waiting (nothing can be used until it is done).
  setupRequired?: boolean;
  // The Sign-in and Instances pages are available (settings can be stored).
  managed?: boolean;
}

// This build, and whether GitHub has a newer one.
export interface VersionView {
  // The tag or short commit; null for a development build.
  name: string | null;
  // unknown: a development build, checking is off, or GitHub didn't answer.
  state: 'current' | 'outdated' | 'unknown';
  // Commits on main since this build, when known.
  behind: number | null;
  // The repository, or what is new when outdated.
  url: string;
}

// ── Settings managed in the app (Sign-in and Instances pages) ─────────────
// Views never contain secrets, only whether one is set.

// Where a setting comes from: environment/config file (read-only here) or
// the app's own stored settings. null = not configured.
export type SettingSource = 'env' | 'app' | null;

export interface OidcSettingsView {
  issuer: string;
  clientId: string;
  clientSecretSet: boolean;
  scopes: string;
  label: string;
  allowedEmails: string[];
  allowedGroups: string[];
  groupsClaim: string;
  acceptStringEmailVerified: boolean;
  allowlistClaim: string;
}

export interface AuthSettingsView {
  // Register this as the redirect URI at the identity provider.
  redirectUri: string;
  // BASE_URL isn't set, so the redirect URI points at localhost.
  baseUrlIsDefault: boolean;
  local: { source: SettingSource; username: string | null };
  oidc: { source: SettingSource; settings: OidcSettingsView | null; pending: OidcSettingsView | null };
  cfAccess: { source: SettingSource; teamDomain: string | null; aud: string | null; viaAccessNow: boolean };
  noLogin: { source: SettingSource };
  // What makes this setup risky, above all when strangers can reach it.
  warnings: string[];
}

export interface LocalLoginInput {
  username: string;
  // Required when local login is first set up; omit to keep the password.
  password?: string;
  // Required to change the password while signed in with it.
  currentPassword?: string;
}

export interface OidcInput {
  issuer: string;
  clientId: string;
  // Omit to keep the stored secret.
  clientSecret?: string;
  scopes: string;
  label: string;
  // Values of `allowlistClaim` that may sign in.
  allowedEmails: string[];
  allowedGroups: string[];
  groupsClaim: string;
  acceptStringEmailVerified: boolean;
  // The claim the allowlist matches: "email" (verified only), or e.g.
  // preferred_username, upn, oid or a custom claim (matched as sent).
  allowlistClaim: string;
  // Both allowlists empty means anyone the issuer authenticates may sign in:
  // that has to be chosen explicitly.
  allowEveryone: boolean;
}

export interface CfAccessInput {
  teamDomain: string;
  aud: string;
}

export interface InstanceView {
  name: string;
  url: string;
  insecureTls: boolean;
  dnsAddress: string | null;
  source: 'env' | 'app';
  passwordSet: boolean;
  // null: not in any site yet.
  site: string | null;
  // The config file sets its site.
  siteFixed: boolean;
}

export interface InstanceInput {
  name: string;
  url: string;
  // Omit to keep the stored password (updates only).
  password?: string;
  insecureTls: boolean;
  dnsAddress?: string;
  // Only for a new instance; required once there are several sites.
  site?: string | undefined;
}

export interface SitesView {
  sites: { id: string; name: string; instances: string[] }[];
  unassigned: string[];
  default: string | null;
  // The site of jobs and backup selections that name no instances; null when
  // it no longer exists, or the token may not see it.
  original: string | null;
  compareAcross: boolean;
}

export interface SiteSettingsView {
  sites: { id: string; name: string; source: 'env' | 'app'; instances: string[]; removable: boolean }[];
  default: string;
  // The site of jobs, backup selections and tokens that name none.
  original: string;
  originalFixed: boolean;
  defaultFixed: boolean;
  compareAcross: boolean;
  compareFixed: boolean;
  warnings: string[];
}

export interface SiteSettingsInput {
  default?: string | undefined;
  compareAcross?: boolean | undefined;
}

export interface SetupInput {
  code: string;
  mode: 'password' | 'none';
  username?: string;
  password?: string;
}

// ── Scheduled sync ────────────────────────────────────────────────────────

export const SYNC_RESOURCES = ['groups', 'domains', 'lists', 'clients', 'dnsHosts', 'dnsCnames'] as const;
export type SyncResource = (typeof SYNC_RESOURCES)[number];
// Settings that are resources of their own (with filters, deletion handling
// and limits): a job's settings part never copies them.
export const RESOURCE_SETTINGS = [
  { path: 'dns.hosts', resource: 'dnsHosts' },
  { path: 'dns.cnameRecords', resource: 'dnsCnames' },
] as const satisfies readonly { path: string; resource: SyncResource }[];

export const TELEPORTER_GRAVITY_TABLES = [
  'group',
  'adlist',
  'adlist_by_group',
  'domainlist',
  'domainlist_by_group',
  'client',
  'client_by_group',
] as const;
export type TeleporterGravityTable = (typeof TELEPORTER_GRAVITY_TABLES)[number];

export interface ResourceFilter {
  enabled: boolean;
  // Glob patterns (* and ?) matched against the entry key, e.g.
  // "deny/exact/*.example.com", "block/https://*", "kids", "nas.lan".
  include: string[];
  exclude: string[];
}

export type SyncSchedule =
  | { type: 'manual' }
  | { type: 'interval'; minutes: number }
  | { type: 'cron'; expression: string; timezone?: string };

export interface SyncJob {
  id: string;
  name: string;
  enabled: boolean;
  // one-way: source → targets; two-way: all participants converge;
  // teleporter: full archive copy from source to targets.
  mode: 'one-way' | 'two-way' | 'teleporter';
  source: string | null;
  // Participants (two-way) or targets (one-way, teleporter); empty = all of
  // the source's site.
  instances: string[];
  // The job may copy between sites.
  crossSite: boolean;
  schedule: SyncSchedule;
  resources: Record<SyncResource, ResourceFilter>;
  deletions: 'propagate' | 'never';
  conflict: 'newest' | 'prefer';
  preference: string[];
  deletionLimit: {
    maxCount?: number;
    maxFraction?: number;
    fractionFloor?: number;
    allowWipe?: boolean;
    resetBelow?: number;
    resetMinEntries?: number;
  };
  settings: { enabled: boolean; source: string | null; include: string[]; exclude: string[] };
  teleporter: { config: boolean; dhcpLeases: boolean; gravity: Record<TeleporterGravityTable, boolean> };
  gravity: 'never' | 'on-adlist-change' | 'always';
  requireAllReachable: boolean;
  // Teleporter backups of the instances a run will change, taken before it
  // writes. auto: when destinations exist; skipped with a note where the
  // instance doesn't allow exports. always: the run stops unless every
  // changed instance reached at least one destination.
  backup: { beforeRun: 'auto' | 'always' | 'never'; destinations: string[] };
}

export interface SyncResourceSummary {
  resource: SyncResource | 'settings';
  upserts: number;
  deletes: number;
  conflicts: number;
  perInstance: Record<string, { upserts: number; deletes: number }>;
  // A few example changes, e.g. "add deny/exact/ads.com on b".
  samples: string[];
}

export interface SyncRun {
  id: string;
  jobId: string;
  jobName: string;
  // Every instance the job read or wrote at the time. Missing in runs saved
  // before sites existed.
  instances?: string[];
  trigger: 'schedule' | 'manual';
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  status: 'ok' | 'no-changes' | 'partial' | 'failed' | 'skipped' | 'aborted';
  message?: string;
  resources: SyncResourceSummary[];
  gravity: string[]; // instances where gravity ran
  errors: { instance?: string; resource?: string; error: string }[];
  // Pre-run backups (absent when none were taken).
  backups?: BackupResult[];
}

export interface SyncJobView extends SyncJob {
  managedBy: 'ui' | 'config';
  // The instances it writes to, with an empty list filled in.
  participants: string[];
  // The instances a run can change, which may include the source.
  changes: string[];
  // Send it with a run to refuse one of a job that has changed since.
  revision: string;
  running: boolean;
  // Why the job can't run (it isn't scheduled until fixed); empty when fine.
  problems: string[];
  nextRun: string | null;
  lastRun: SyncRun | null;
}

export interface SyncOverview {
  persistence: boolean; // false when DATA_DIR isn't configured/writable
  persistenceError?: string;
  configErrors: string[];
  jobs: SyncJobView[];
}

// ── Backups ───────────────────────────────────────────────────────────────

export interface BackupDestinationView {
  id: string;
  type: 'local' | 's3' | 'webdav';
  target: string; // without credentials
}

export interface BackupItem {
  destination: string;
  name: string; // canonical object name
  instance: string | null; // configured instance this belongs to (null if unknown)
  instanceSlug: string;
  time: string;
  reason: string; // manual | scheduled | pre-sync-<job>
  encrypted: boolean;
  size: number;
}

export interface BackupResult {
  instance: string;
  destination?: string;
  ok: boolean;
  name?: string;
  error?: string;
  // The instance doesn't allow exporting (app password without app_sudo).
  notPermitted?: boolean;
}

export interface BackupRun {
  startedAt: string;
  finishedAt: string;
  reason: string;
  results: BackupResult[];
}

// ── Backup settings (admin) ───────────────────────────────────────────────

// env: environment or config file (read-only here); app: stored by the app;
// default: built in.
export type BackupSettingSource = 'env' | 'app' | 'default';

// Editable fields only for destinations the app stores. Credentials are
// never sent back: only whether they are set.
export type BackupDestinationFields =
  | { type: 'local'; path: string }
  | {
      type: 's3';
      endpoint: string | null;
      region: string;
      bucket: string;
      prefix: string;
      forcePathStyle: boolean;
      insecureTls: boolean;
      accessKeyIdSet: boolean;
      secretAccessKeySet: boolean;
    }
  | { type: 'webdav'; url: string; username: string | null; passwordSet: boolean; insecureTls: boolean };

export interface BackupDestinationSettingsView {
  id: string;
  type: 'local' | 's3' | 'webdav';
  source: BackupSettingSource;
  target: string; // without credentials
  fields: BackupDestinationFields | null; // null unless source is 'app'
}

export interface BackupSetting<T> {
  source: BackupSettingSource;
  value: T;
}

export interface BackupSettingsView {
  destinations: BackupDestinationSettingsView[];
  schedule: BackupSetting<SyncSchedule>;
  // Empty: all instances of the site jobs and backups belong to by default;
  // `effective` has them filled in.
  instances: BackupSetting<string[]> & { effective: string[] };
  retention: {
    keepLast: BackupSetting<number>;
    keepDays: BackupSetting<number | null>; // null: no age limit
    keepPreSync: BackupSetting<number>;
  };
  // The DATA_DIR/backups destination: available when the environment and
  // config file name no destination; it can be turned off here.
  builtIn: { available: boolean; enabled: boolean };
  // The passphrase can only be set in the environment or config file.
  encryption: boolean;
  // Stored settings the environment overrides, or that no longer work.
  warnings: string[];
}

// Secrets left out keep the stored ones (updates only).
export type BackupDestinationInput =
  | { id: string; type: 'local'; path: string }
  | {
      id: string;
      type: 's3';
      endpoint?: string;
      region: string;
      bucket: string;
      prefix: string;
      accessKeyId?: string;
      secretAccessKey?: string;
      forcePathStyle: boolean;
      insecureTls: boolean;
    }
  | { id: string; type: 'webdav'; url: string; username?: string; password?: string; insecureTls: boolean };

// Settings left out are kept; ones set in the environment can't be changed.
export interface BackupPolicyInput {
  schedule?: SyncSchedule;
  instances?: string[];
  retention?: { keepLast?: number; keepDays?: number | null; keepPreSync?: number };
}

export interface BackupsOverview {
  destinations: BackupDestinationView[];
  backups: BackupItem[];
  listErrors: Record<string, string>;
  schedule: SyncSchedule;
  nextRun: string | null;
  retention: { keepLast: number; keepDays?: number; keepPreSync: number };
  encryption: boolean;
  configErrors: string[];
  lastRun: BackupRun | null;
}

// ── Companion services (Unbound, dnsdist) ──────────────────────────────────

export type CompanionKind = 'unbound' | 'dnsdist';

// How a value is shown: per second (rates), percent, milliseconds, bytes,
// seconds (durations) or a plain count.
export type CompanionUnit = 'perSecond' | 'percent' | 'ms' | 'bytes' | 'seconds' | 'count';

export interface CompanionStatView {
  id: string;
  label: string;
  unit: CompanionUnit;
  // null: not available (yet), e.g. the exporter doesn't report it, or a
  // rate before the second reading.
  value: number | null;
}

// A dnsdist backend (downstream server).
export interface CompanionBackendView {
  name: string;
  address: string | null;
  up: boolean | null;
  latencyMs: number | null;
  queriesPerSecond: number | null;
}

export type CompanionRange = '1h' | '24h' | '7d';

export interface CompanionView {
  name: string;
  kind: CompanionKind;
  // The Pi-holes it serves; empty = the whole fleet.
  instances: string[];
  source: 'scrape' | 'prometheus';
  // ok: answering; down: reachable, but reports its service down (or
  // Prometheus can't scrape it); error: no reading (see `error`); waiting:
  // not read yet.
  state: 'ok' | 'down' | 'error' | 'waiting';
  error: string | null;
  // When the values were read (Unix seconds).
  checkedAt: number | null;
  version: string | null;
  stats: CompanionStatView[];
  backends: CompanionBackendView[];
  // History ranges this endpoint can show.
  ranges: CompanionRange[];
}

export interface CompanionHistoryView {
  range: CompanionRange;
  // Seconds between points.
  step: number;
  series: { id: string; label: string; unit: CompanionUnit }[];
  // `values` follows `series`; null = no value at that time.
  points: { t: number; values: (number | null)[] }[];
}

// ── Query log ───────────────────────────────────────────────────────────────

export interface QueryRow {
  instance: string;
  // Pi-hole's own query id: unique per instance, not across the fleet.
  id: number;
  // Unix time in seconds (with fractions).
  time: number;
  type: string;
  domain: string;
  // The domain blocked during CNAME inspection, if that is what blocked it.
  cname: string | null;
  status: string | null;
  blocked: boolean;
  clientIp: string;
  clientName: string | null;
  reply: string | null;
  // Milliseconds; null when Pi-hole has no reply time.
  replyMs: number | null;
  upstream: string | null;
  dnssec: string | null;
  // The allow/deny entry or adlist that decided this query; null when none did
  // or Pi-hole doesn't say.
  rule: QueryRule | null;
}

// Pi-hole's `list_id`: an allow/deny entry (exact or regex) or an adlist (block
// or allow list) of the row's instance. `entry` is null when that instance no
// longer has it or its lists could not be read.
export type QueryRule =
  | { source: 'domain'; id: number; entry: { domain: string; type: DomainType; kind: DomainKind } | null }
  | { source: 'list'; id: number; entry: { address: string; type: ListType } | null };

// Where each instance's next page starts: the newest query id it may show,
// just below the oldest one already shown. Ids don't change when a query's
// status does, so a filter can't make a page skip or repeat queries.
export interface QueryPosition {
  instance: string;
  cursor: number;
  // Continue in Pi-hole's long-term database: the page has gone past the
  // queries the instance keeps in memory (about the last 24 hours).
  disk?: boolean;
}

export interface QueryFilters {
  domain?: string;
  // An IP address or a client name; `*` matches any characters.
  client?: string;
  // One Pi-hole status (GRAVITY, FORWARDED, …).
  status?: string;
  type?: string;
  // An upstream server, or Pi-hole's groups: blocklist, permitted, cache.
  upstream?: string;
}

export interface QueryLogRequest {
  instances?: string[];
  // Rows per page.
  limit?: number;
  filters?: QueryFilters;
  // Unix seconds: queries at or after `from` and before `until`. A `from`
  // older than what an instance keeps in memory reads on into its long-term
  // database once the in-memory queries run out. Send the same values with
  // every page of one log.
  from?: number;
  until?: number;
  // Omitted for the newest queries; the `next` of an earlier page for older ones.
  page?: QueryPosition[];
}

export interface QueryLogPage {
  rows: QueryRow[];
  // null when every instance has run out of queries.
  next: QueryPosition[] | null;
  // Instances that could not be read, with the reason. For older queries a
  // failure loads nothing and `next` stays where it was, so a retry neither
  // skips that instance's queries nor shows them out of order.
  errors: Record<string, string>;
}

export interface QuerySuggestions {
  status: string[];
  type: string[];
  upstream: string[];
}

// ── Companion settings (Unbound & dnsdist settings page) ───────────────────

// Credentials for a companion endpoint or the Prometheus server. In input, a
// left-out value or password keeps the stored one while the server (origin)
// and the header name or user name stay the same.
export type CompanionAuthInput =
  | { type: 'none' }
  | { type: 'header'; header: string; value?: string }
  | { type: 'basic'; username: string; password?: string };

export interface CompanionTargetInput {
  url: string;
  auth: CompanionAuthInput;
  insecureTls: boolean;
}

export interface CompanionEndpointInput {
  name: string;
  kind: CompanionKind;
  // The Pi-holes it serves; empty = the whole fleet.
  instances: string[];
  source: ({ type: 'scrape' } & CompanionTargetInput) | { type: 'prometheus'; labels: [string, string][] };
}

// Stored credentials are only shown as set.
export type CompanionAuthFields =
  | { type: 'none' }
  | { type: 'header'; header: string; valueSet: boolean }
  | { type: 'basic'; username: string; passwordSet: boolean };

export interface CompanionTargetFields {
  url: string;
  auth: CompanionAuthFields;
  insecureTls: boolean;
}

export type CompanionEndpointFields =
  | ({ type: 'scrape' } & CompanionTargetFields)
  | { type: 'prometheus'; labels: [string, string][] };

export interface CompanionEndpointSettingsView {
  name: string;
  kind: CompanionKind;
  instances: string[];
  source: 'env' | 'app';
  read: 'scrape' | 'prometheus';
  // The URL, or the Prometheus label matchers.
  target: string;
  // Only for endpoints stored by the app.
  fields: CompanionEndpointFields | null;
}

// Whether the Prometheus server answers now, and the Unbound and dnsdist
// series it has.
export interface PrometheusStatusView {
  ok: boolean;
  error: string | null;
  // Unix seconds.
  checkedAt: number;
  // `usedBy`: the endpoint that reads these series; null when none does yet.
  found: { kind: CompanionKind; labels: [string, string][]; usedBy: string | null }[];
}

export interface CompanionSettingsView {
  prometheus: { source: 'env' | 'app'; url: string; fields: CompanionTargetFields | null } | null;
  endpoints: CompanionEndpointSettingsView[];
  warnings: string[];
}
