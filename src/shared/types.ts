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
}

export interface PiGroup {
  id: number;
  name: string;
  comment: string | null;
  enabled: boolean;
}

export interface PiClient {
  id: number;
  client: string;
  name?: string | null;
  comment: string | null;
  groups: number[];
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
}

export interface ListEntry {
  address: string;
  type: ListType;
  comment: string | null;
  groups: string[];
  enabled: boolean;
  number?: number;
  status?: number;
}

export interface GroupEntry {
  name: string;
  comment: string | null;
  enabled: boolean;
}

export interface ClientEntry {
  client: string;
  comment: string | null;
  groups: string[];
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
  differs: boolean;
  secret: boolean;
  ignored: boolean;
  restartsDns: boolean;
  // instances where the value is set by an environment variable (read-only via API)
  envLocked: string[];
  type?: string;
  description?: string;
}

export interface SettingsDiff {
  instances: string[];
  errors: Record<string, string>;
  rows: ConfigRow[];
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
}

export interface AuditEntry {
  id: number;
  time: string;
  user: string;
  action: string;
  detail: string;
  results: { instance: string; ok: boolean; error?: string }[];
}

export interface MeResponse {
  authenticated: boolean;
  user?: string;
  method?: 'local' | 'oidc' | 'cfaccess' | 'none';
  csrfToken?: string;
  methods: { local: boolean; oidc: { label: string } | null; cfAccess: boolean };
}
