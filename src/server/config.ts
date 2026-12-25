// Configuration: environment variables, optionally combined with a YAML file
// (CONFIG_FILE). Environment wins where both set the same thing.
//
// Instances:
//   PIHOLE_INSTANCES="name|url|password,name2|url2|password2"
//   (name and url must not contain `|`; the password must not contain `,` —
//   use the YAML file or *_FILE secrets for passwords with commas)
// or in YAML:
//   instances:
//     - name: primary
//       url: http://192.168.1.2
//       password: app-password        # or passwordFile: /run/secrets/pihole1
//       insecureTls: false            # accept a self-signed HTTPS certificate
//       dnsAddress: 192.168.1.2       # optional: also check DNS answers after a restart

import { type BuildInfo, buildInfo } from './version.js';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { field, own } from '../shared/safe.js';
import { type BackupsBase, type BackupsConfig, loadBackupsBase, resolveBackups } from './backups/config.js';
import { type CompanionsConfig, loadCompanions } from './companions/config.js';
import { type ApiTokenConfig, loadFileTokens } from './api/tokens.js';
import { loadFileSites, Sites, type SitesBase } from './sites.js';
import { readOperatorFile, secretEnv } from './secrets.js';

export interface InstanceConfig {
  name: string;
  url: string;
  password: string;
  insecureTls: boolean;
  dnsAddress?: string;
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  label: string;
  // Values of `allowlistClaim` that may sign in (the name dates from when
  // only the email could be matched).
  allowedEmails: string[];
  allowedGroups: string[];
  groupsClaim: string;
  // The claim the allowlist matches: "email" (only when the provider marks it
  // verified), or any other claim, e.g. preferred_username, upn or oid.
  allowlistClaim: string;
  // Accept email_verified as the string "true" (some providers, e.g. AWS Cognito).
  acceptStringEmailVerified: boolean;
}

export interface AuthConfig {
  disabled: boolean;
  sessionSecret: string | null;
  sessionTtlHours: number;
  local: { username: string; passwordHash: string } | null;
  oidc: OidcConfig | null;
  cfAccess: { teamDomain: string; aud: string } | null;
}

// Tunables. Every one can be set by environment variable or in the YAML
// file's `limits:` block (env wins); defaults suit most setups.
export interface Limits {
  piholeConcurrency: number; // PIHOLE_CONCURRENCY — parallel API calls per instance
  statsTopDepth: number; // STATS_TOP_DEPTH — per-instance depth for combined top lists
  healthTimeoutSeconds: number; // HEALTH_TIMEOUT_SECONDS — wait for an instance after a restart
  healthProbeName: string; // HEALTH_PROBE_NAME — name resolved for the DNS health check
  loginMaxAttempts: number; // LOGIN_MAX_ATTEMPTS — failed logins per client per window
  loginWindowMinutes: number; // LOGIN_WINDOW_MINUTES
  loginChecksPerMinute: number; // LOGIN_CHECKS_PER_MINUTE — fleet-wide password checks per minute
  loginMaxConcurrent: number; // LOGIN_MAX_CONCURRENT — password checks running at once
  auditLogSize: number; // AUDIT_LOG_SIZE — activity entries kept in memory
  syncRunHistory: number; // SYNC_RUN_HISTORY — sync runs kept on disk
}

export const DEFAULT_LIMITS: Limits = {
  piholeConcurrency: 4,
  statsTopDepth: 100,
  healthTimeoutSeconds: 60,
  healthProbeName: 'pi.hole',
  loginMaxAttempts: 10,
  loginWindowMinutes: 15,
  loginChecksPerMinute: 30,
  loginMaxConcurrent: 4,
  auditLogSize: 200,
  syncRunHistory: 100,
};

export interface AppConfig {
  port: number;
  baseUrl: string;
  cookieSecure: boolean;
  trustProxy: string | boolean | number;
  build: BuildInfo;
  instances: InstanceConfig[];
  settingsDiff: { ignore: string[] };
  requestTimeoutMs: number;
  auth: AuthConfig;
  limits: Limits;
  // Directory for persistent state (sync jobs, sync baselines, run history).
  // Empty = no persistence: UI-managed and two-way sync jobs are unavailable.
  dataDir: string | null;
  // Sync jobs defined in the YAML file (validated by the sync module).
  syncJobs: unknown[];
  backups: BackupsConfig;
  // The environment and config file part of `backups`, which stored settings
  // are applied to.
  backupsBase: BackupsBase;
  // Unbound and dnsdist endpoints whose stats are shown (optional).
  companions: CompanionsConfig;
  // API tokens (by their hash) from the config file, and after merging,
  // those created in the app.
  apiTokens: ApiTokenConfig[];
  // Which site each instance belongs to, and the config file part of it,
  // which stored settings are applied to.
  sites: Sites;
  sitesBase: SitesBase;
}

// Keys that are expected to differ between instances (network identity, paths,
// TLS material) — hidden from the settings diff by default.
export const DEFAULT_DIFF_IGNORE = [
  'dns.interface',
  'dns.reply.host.*',
  'dns.reply.blocking.*',
  'webserver.domain',
  'webserver.port',
  'webserver.tls.*',
  'webserver.paths.*',
  'files.*',
];

const yamlSchema = z
  .object({
    instances: z
      .array(
        z.object({
          name: z.string().min(1),
          url: z.string().url(),
          password: z.string().optional(),
          passwordFile: z.string().optional(),
          insecureTls: z.boolean().optional(),
          dnsAddress: z.string().optional(),
          site: z.string().min(1).optional(),
        })
      )
      .optional(),
    sites: z.unknown().optional(),
    settingsDiff: z
      .object({
        ignore: z.array(z.string()).optional(),
        ignoreDefaults: z.boolean().optional(),
      })
      .optional(),
    limits: z
      .object({
        piholeConcurrency: z.number().int().min(1).max(64).optional(),
        statsTopDepth: z.number().int().min(10).max(10_000).optional(),
        healthTimeoutSeconds: z.number().int().min(5).max(3600).optional(),
        healthProbeName: z.string().min(1).optional(),
        loginMaxAttempts: z.number().int().min(1).max(10_000).optional(),
        loginWindowMinutes: z.number().int().min(1).max(1440).optional(),
        loginChecksPerMinute: z.number().int().min(1).max(10_000).optional(),
        loginMaxConcurrent: z.number().int().min(1).max(64).optional(),
        auditLogSize: z.number().int().min(10).max(100_000).optional(),
        syncRunHistory: z.number().int().min(1).max(100_000).optional(),
      })
      .optional(),
    dataDir: z.string().optional(),
    sync: z.object({ jobs: z.array(z.unknown()).optional() }).optional(),
    backups: z.unknown().optional(),
    companions: z.unknown().optional(),
    api: z.unknown().optional(),
  })
  .passthrough();

// Positive integer from the environment within [min, max], else undefined.
function envInt(env: NodeJS.ProcessEnv, name: string, min: number, max: number): number | undefined {
  const raw = own(env, name);
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max} (got "${raw}")`);
  }
  return n;
}

function loadLimits(env: NodeJS.ProcessEnv, file: Partial<Limits> | undefined): Limits {
  const pick = <K extends keyof Limits>(key: K, fromEnv: Limits[K] | undefined): Limits[K] =>
    fromEnv ?? (file ? field(file, key) : undefined) ?? field(DEFAULT_LIMITS, key);
  return {
    piholeConcurrency: pick('piholeConcurrency', envInt(env, 'PIHOLE_CONCURRENCY', 1, 64)),
    statsTopDepth: pick('statsTopDepth', envInt(env, 'STATS_TOP_DEPTH', 10, 10_000)),
    healthTimeoutSeconds: pick('healthTimeoutSeconds', envInt(env, 'HEALTH_TIMEOUT_SECONDS', 5, 3600)),
    healthProbeName: pick('healthProbeName', own(env, 'HEALTH_PROBE_NAME') || undefined),
    loginMaxAttempts: pick('loginMaxAttempts', envInt(env, 'LOGIN_MAX_ATTEMPTS', 1, 10_000)),
    loginWindowMinutes: pick('loginWindowMinutes', envInt(env, 'LOGIN_WINDOW_MINUTES', 1, 1440)),
    loginChecksPerMinute: pick('loginChecksPerMinute', envInt(env, 'LOGIN_CHECKS_PER_MINUTE', 1, 10_000)),
    loginMaxConcurrent: pick('loginMaxConcurrent', envInt(env, 'LOGIN_MAX_CONCURRENT', 1, 64)),
    auditLogSize: pick('auditLogSize', envInt(env, 'AUDIT_LOG_SIZE', 10, 100_000)),
    syncRunHistory: pick('syncRunHistory', envInt(env, 'SYNC_RUN_HISTORY', 1, 100_000)),
  };
}

export function parsePiholeInstances(raw: string): InstanceConfig[] {
  const out: InstanceConfig[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('|');
    const name = (parts.at(0) ?? '').trim();
    const url = (parts.at(1) ?? '').trim();
    if (!name || !url) continue;
    out.push({
      name,
      url: normalizeUrl(url),
      // Trimmed like the other homelab tools that share this format, so the
      // same value works everywhere. Passwords with edge spaces go in YAML.
      password: parts.slice(2).join('|').trim(),
      insecureTls: false,
    });
  }
  return out;
}

export function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/api$/, '');
}

// The claim the SSO allowlist matches by default: the email, verified.
export const DEFAULT_ALLOWLIST_CLAIM = 'email';

// Claims holding names or addresses, which providers don't keep in one case.
// Everything else (oid, sub, custom claims) is an identifier and must match
// exactly.
const CASE_INSENSITIVE_CLAIMS: ReadonlySet<string> = new Set(['email', 'preferred_username', 'upn']);

// Whether `claim` holds a name or address rather than an identifier.
export function isNameClaim(claim: string): boolean {
  return CASE_INSENSITIVE_CLAIMS.has(claim);
}

// A value of `claim` as the allowlist compares it.
export function allowlistValue(claim: string, value: string): string {
  return CASE_INSENSITIVE_CLAIMS.has(claim) ? value.toLowerCase() : value;
}

function list(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// Docker Compose (and Portainer, which passes stack variables as an env file)
// treat `$` as a variable reference, so an argon2 hash must be written with
// every `$` doubled there. Accept that form everywhere, e.g. also with
// `docker run -e`, by undoing the doubling.
export function normalizePasswordHash(v: string | undefined): string | undefined {
  if (!v) return v;
  return v.startsWith('$$') ? v.replaceAll('$$', '$') : v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  let fileCfg: z.infer<typeof yamlSchema> = {};
  if (env.CONFIG_FILE) {
    const raw = readOperatorFile(env.CONFIG_FILE);
    fileCfg = yamlSchema.parse(parseYaml(raw) ?? {});
  }

  // Instances: YAML first, then env entries override/add by name. A name
  // twice in the same source is an error (the later entry would silently
  // replace the earlier one).
  const once = (names: string[], source: string) => {
    const seen = new Set<string>();
    for (const n of names) {
      if (seen.has(n)) throw new Error(`Duplicate instance name "${n}" in ${source}.`);
      seen.add(n);
    }
  };
  const envInstances = parsePiholeInstances(env.PIHOLE_INSTANCES ?? '');
  once((fileCfg.instances ?? []).map((i) => i.name), 'CONFIG_FILE');
  once(envInstances.map((i) => i.name), 'PIHOLE_INSTANCES');
  const byName = new Map<string, InstanceConfig>();
  for (const i of fileCfg.instances ?? []) {
    const password = i.passwordFile
      ? readOperatorFile(i.passwordFile).trim()
      : (i.password ?? '');
    byName.set(i.name, {
      name: i.name,
      url: normalizeUrl(i.url),
      password,
      insecureTls: i.insecureTls ?? false,
      dnsAddress: i.dnsAddress,
    });
  }
  for (const i of envInstances) {
    const prev = byName.get(i.name);
    byName.set(i.name, { ...prev, ...i, insecureTls: prev?.insecureTls ?? false });
  }

  const port = Number(env.PORT ?? 8080);
  const baseUrl = (env.BASE_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');

  const ignore = [
    ...(fileCfg.settingsDiff?.ignoreDefaults === false ? [] : DEFAULT_DIFF_IGNORE),
    ...(fileCfg.settingsDiff?.ignore ?? []),
    ...list(env.SETTINGS_DIFF_IGNORE),
  ];

  const passwordHash = normalizePasswordHash(secretEnv(env, 'ADMIN_PASSWORD_HASH'));
  const oidcIssuer = env.OIDC_ISSUER;
  const oidcClientId = env.OIDC_CLIENT_ID;
  const allowlistClaim = (env.OIDC_ALLOWLIST_CLAIM ?? '').trim() || DEFAULT_ALLOWLIST_CLAIM;
  const cfTeam = env.CF_ACCESS_TEAM_DOMAIN;
  const cfAud = env.CF_ACCESS_AUD;

  const auth: AuthConfig = {
    disabled: env.AUTH_DISABLED === 'true',
    sessionSecret: secretEnv(env, 'SESSION_SECRET') ?? null,
    sessionTtlHours: envInt(env, 'SESSION_TTL_HOURS', 1, 8760) ?? 12,
    local: passwordHash
      ? { username: env.ADMIN_USERNAME || 'admin', passwordHash }
      : null,
    oidc:
      oidcIssuer && oidcClientId
        ? {
            issuer: oidcIssuer,
            clientId: oidcClientId,
            clientSecret: secretEnv(env, 'OIDC_CLIENT_SECRET') ?? '',
            scopes: env.OIDC_SCOPES || 'openid profile email',
            label: env.OIDC_LABEL || 'Single sign-on',
            allowedEmails: list(env.OIDC_ALLOWED_EMAILS).map((e) => allowlistValue(allowlistClaim, e)),
            allowedGroups: list(env.OIDC_ALLOWED_GROUPS),
            groupsClaim: env.OIDC_GROUPS_CLAIM || 'groups',
            allowlistClaim,
            acceptStringEmailVerified: env.OIDC_ACCEPT_STRING_EMAIL_VERIFIED === 'true',
          }
        : null,
    cfAccess: cfTeam && cfAud ? { teamDomain: normalizeTeamDomain(cfTeam), aud: cfAud } : null,
  };

  const backupsBase = loadBackupsBase(fileCfg.backups, env, (env.DATA_DIR ?? fileCfg.dataDir ?? '').trim() || null);
  const instances = [...byName.values()];
  const sitesBase = loadFileSites(
    fileCfg.sites,
    new Map((fileCfg.instances ?? []).flatMap((i) => (i.site === undefined ? [] : [[i.name, i.site] as const])))
  );
  return {
    port,
    baseUrl,
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : baseUrl.startsWith('https://'),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    build: buildInfo(env),
    instances,
    sites: Sites.resolve(sitesBase, undefined, instances.map((i) => i.name)).sites,
    sitesBase,
    settingsDiff: { ignore },
    requestTimeoutMs: envInt(env, 'PIHOLE_TIMEOUT_MS', 1000, 600_000) ?? 15000,
    auth,
    limits: loadLimits(env, fileCfg.limits),
    dataDir: (env.DATA_DIR ?? fileCfg.dataDir ?? '').trim() || null,
    syncJobs: fileCfg.sync?.jobs ?? [],
    backups: resolveBackups(backupsBase).config,
    backupsBase,
    companions: loadCompanions(fileCfg.companions, env),
    apiTokens: loadFileTokens(fileCfg.api),
  };
}

export function normalizeTeamDomain(v: string): string {
  const host = v.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return host.includes('.') ? host : `${host}.cloudflareaccess.com`;
}

function parseTrustProxy(v: string | undefined): string | boolean | number {
  // Default: trust no proxy headers, so X-Forwarded-For can't be spoofed to
  // dodge the login limiter. Set TRUST_PROXY to your reverse proxy's address
  // (e.g. "172.18.0.0/16" or "1") to see real client IPs.
  if (v === undefined || v === '') return false;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

// Validates the combination; returns human-readable problems (empty = OK).
// `managed`: settings can also come from the app (DATA_DIR is set), so no
// instances yet and no sign-in method yet are not errors: the first-run setup
// and the Instances page take care of them.
export function validateConfig(cfg: AppConfig, opts: { managed?: boolean } = {}): string[] {
  const problems: string[] = [];
  if (cfg.instances.length === 0 && !opts.managed) {
    problems.push('No Pi-hole instances configured (PIHOLE_INSTANCES or CONFIG_FILE).');
  }
  const names = new Set<string>();
  for (const i of cfg.instances) {
    if (names.has(i.name)) problems.push(`Duplicate instance name "${i.name}".`);
    names.add(i.name);
  }
  problems.push(...cfg.backups.errors);
  const a = cfg.auth;
  const anyMethod = Boolean(a.local || a.oidc || a.cfAccess);
  if (!anyMethod && !a.disabled && !opts.managed) {
    problems.push(
      'No authentication configured. Set ADMIN_PASSWORD_HASH, OIDC_* or CF_ACCESS_*, ' +
        'or set AUTH_DISABLED=true to run without login (only behind another auth layer).'
    );
  }
  // Without login everyone gets in, so a configured sign-in method would
  // protect nothing: refuse the mix rather than guess which was meant.
  if (anyMethod && a.disabled) {
    problems.push(
      'AUTH_DISABLED=true is set together with a sign-in method (password, SSO or Cloudflare Access), ' +
        'which would let everyone in without signing in. Remove AUTH_DISABLED or the sign-in settings.'
    );
  }
  if ((a.local || a.oidc) && (!a.sessionSecret || a.sessionSecret.length < 32)) {
    problems.push('SESSION_SECRET must be set to at least 32 characters for local or OIDC login.');
  }
  if (a.oidc && !a.oidc.clientSecret) {
    problems.push('OIDC_CLIENT_SECRET is required when OIDC is enabled.');
  }
  return problems;
}
