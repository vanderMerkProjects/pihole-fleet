// Settings managed in the app (first-run setup, Sign-in, Instances, Backup
// settings and Unbound & dnsdist settings pages), stored in
// DATA_DIR/app-settings.json. The file holds secrets (password hash, session
// secret, OIDC client secret, Pi-hole app passwords, backup storage and
// companion credentials, API token hashes), so it is
// written owner-only and its values never go back to the browser.
//
// Environment and YAML configuration always win: a sign-in method or an
// instance or backup setting defined there is used as is and shown as "set
// by environment".
// That also is the way back in after a lockout: set ADMIN_PASSWORD_HASH.

import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { type AppConfig, DEFAULT_ALLOWLIST_CLAIM, type InstanceConfig, type OidcConfig } from '../config.js';
import { replaceFile } from '../fsutil.js';
import { resolveBackups, storedBackupsSchema } from '../backups/config.js';
import { type CompanionSources, resolveCompanions, storedCompanionsSchema } from '../companions/config.js';
import { Sites, storedSitesSchema } from '../sites.js';
import { resolveTokens, storedTokenSchema } from '../api/tokens.js';

const oidcSchema = z.object({
  issuer: z.string().url(),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  scopes: z.string().min(1),
  label: z.string().min(1),
  allowedEmails: z.array(z.string()),
  allowedGroups: z.array(z.string()),
  groupsClaim: z.string().min(1),
  acceptStringEmailVerified: z.boolean(),
  // Missing in settings saved before the claim could be chosen. Trimmed, as
  // in the environment, for a hand-edited file.
  allowlistClaim: z.string().trim().min(1).default(DEFAULT_ALLOWLIST_CLAIM),
});

const instanceSchema = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  password: z.string(),
  insecureTls: z.boolean(),
  dnsAddress: z.string().optional(),
});

const storedSchema = z.object({
  version: z.literal(1),
  sessionSecret: z.string().min(32),
  auth: z.object({
    local: z.object({ username: z.string().min(1), passwordHash: z.string().min(1) }).optional(),
    oidc: oidcSchema.optional(),
    cfAccess: z.object({ teamDomain: z.string().min(1), aud: z.string().min(1) }).optional(),
    // "No login": only for running behind another sign-in layer. Turned off
    // whenever a sign-in method is added in the app.
    noLogin: z.boolean().optional(),
  }),
  instances: z.array(instanceSchema),
  // Missing in settings saved before backups could be set up in the app.
  backups: storedBackupsSchema.optional(),
  // Missing in settings saved before companions could be set up in the app.
  companions: storedCompanionsSchema.optional(),
  // Missing in settings saved before API tokens existed.
  apiTokens: z.array(storedTokenSchema).optional(),
  // Missing in settings saved before sites existed (then there is one site).
  sites: storedSitesSchema.optional(),
});

export type StoredSettings = z.infer<typeof storedSchema>;

export function emptySettings(): StoredSettings {
  return { version: 1, sessionSecret: randomBytes(32).toString('hex'), auth: {}, instances: [] };
}

// Reads and writes the settings document. Writes are queued, atomic (temp
// file + rename) and owner-only.
export class SettingsFile {
  private queue: Promise<unknown> = Promise.resolve();
  readonly path: string;

  constructor(dir: string) {
    this.path = join(dir, 'app-settings.json');
  }

  // null when there is no settings file yet. An unreadable or invalid file is
  // an error, never "no settings": treating it as missing would reopen setup.
  async read(): Promise<StoredSettings | null> {
    let text: string;
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed name inside DATA_DIR
      text = await readFile(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error(`${this.path} is not valid JSON`);
    }
    const parsed = storedSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`${this.path} is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    }
    return parsed.data;
  }

  write(value: StoredSettings): Promise<void> {
    const text = JSON.stringify(storedSchema.parse(value), null, 2);
    const run = this.queue.then(() => this.writeNow(text));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async writeNow(text: string): Promise<void> {
    const dir = join(this.path, '..');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- DATA_DIR is operator configuration
    await mkdir(dir, { recursive: true });
    const tmp = `${this.path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed name inside DATA_DIR
      await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
      await replaceFile(tmp, this.path);
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed name inside DATA_DIR
      await chmod(this.path, 0o600).catch(() => undefined);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }
}

export type Source = 'env' | 'app';

export interface Sources {
  local: Source | null;
  oidc: Source | null;
  cfAccess: Source | null;
  noLogin: Source | null;
  sessionSecret: Source | null;
  // Per instance name.
  instances: Map<string, Source>;
  companions: CompanionSources;
}

export interface Merged {
  cfg: AppConfig;
  sources: Sources;
  // Stored values that environment configuration overrides, and settings
  // that work but are probably not what was meant.
  warnings: string[];
  // The part of `warnings` about signing in.
  authWarnings: string[];
  // The part of `warnings` about backup settings.
  backupWarnings: string[];
  // The part of `warnings` about companions.
  companionWarnings: string[];
  // The part of `warnings` about API tokens.
  tokenWarnings: string[];
  // The part of `warnings` about sites.
  siteWarnings: string[];
}

// Combines the environment/YAML configuration with the stored settings.
// Environment wins per sign-in method and per instance name.
export function mergeSettings(envCfg: AppConfig, stored: StoredSettings | null): Merged {
  const a = envCfg.auth;
  const s = stored?.auth ?? {};
  const warnings: string[] = [];
  const pick = <T>(fromEnv: T | null, fromApp: T | undefined): [T | null, Source | null] =>
    fromEnv ? [fromEnv, 'env'] : fromApp ? [fromApp, 'app'] : [null, null];

  const [local, localSrc] = pick(a.local, s.local);
  const [oidc, oidcSrc] = pick<OidcConfig>(a.oidc, s.oidc);
  const [cfAccess, cfSrc] = pick(a.cfAccess, s.cfAccess);
  // A stored "no login" only applies while no sign-in method exists at all:
  // once one is configured (here or in the environment), sign-in is required.
  const noLoginSrc: Source | null = a.disabled ? 'env' : s.noLogin && !local && !oidc && !cfAccess ? 'app' : null;
  const [sessionSecret, secretSrc] = pick(a.sessionSecret, stored?.sessionSecret);

  const instances: InstanceConfig[] = [...envCfg.instances];
  const instanceSources = new Map<string, Source>(envCfg.instances.map((i) => [i.name, 'env' as const]));
  for (const i of stored?.instances ?? []) {
    if (instanceSources.has(i.name)) {
      warnings.push(`Instance "${i.name}" is also set in the environment or config file, which wins.`);
      continue;
    }
    instances.push({ ...i });
    instanceSources.set(i.name, 'app');
  }

  const sites = Sites.resolve(envCfg.sitesBase, stored?.sites, instances.map((i) => i.name));
  warnings.push(...sites.warnings);

  const backups = resolveBackups(envCfg.backupsBase, stored?.backups);
  warnings.push(...backups.warnings);

  const companions = resolveCompanions(envCfg.companions, stored?.companions);
  const companionWarnings = [...companions.warnings];
  for (const e of companions.config.endpoints) {
    const unknown = e.instances.filter((n) => !instanceSources.has(n));
    if (unknown.length) {
      companionWarnings.push(`Companion "${e.name}" names Pi-hole instance(s) that don't exist: ${unknown.join(', ')}.`);
    }
  }
  warnings.push(...companionWarnings);

  const tokens = resolveTokens(envCfg.apiTokens, stored?.apiTokens);
  const siteIds = new Set(sites.sites.list.map((x) => x.id));
  for (const t of tokens.tokens) {
    const gone = Array.isArray(t.sites) ? t.sites.filter((x) => !siteIds.has(x)) : [];
    if (gone.length) tokens.warnings.push(`API token "${t.name}" names site(s) that don't exist: ${gone.join(', ')}.`);
  }
  warnings.push(...tokens.warnings);

  const authWarnings: string[] = [];
  if (oidc && oidc.allowedEmails.length === 0 && oidc.allowedGroups.length === 0) {
    authWarnings.push(
      `SSO has no allowed accounts (matched on the "${oidc.allowlistClaim}" claim) or groups, so every account the identity provider signs in gets access. ` +
        'Set OIDC_ALLOWED_EMAILS or OIDC_ALLOWED_GROUPS (or the allowlist on the Sign-in page) unless the provider itself limits who can sign in.'
    );
  }
  if (oidc && oidc.allowlistClaim === 'email' && oidc.allowedEmails.length > 0 && isEntraIssuer(oidc.issuer)) {
    authWarnings.push(
      'SSO matches allowed accounts on a verified email, but Microsoft Entra ID never marks emails verified, so nobody on the list can sign in. ' +
        'Set OIDC_ALLOWLIST_CLAIM (or the claim on the Sign-in page) to oid, the immutable object ID of the account.'
    );
  }
  warnings.push(...authWarnings);

  return {
    cfg: {
      ...envCfg,
      instances,
      sites: sites.sites,
      backups: backups.config,
      companions: companions.config,
      apiTokens: tokens.tokens,
      auth: { ...a, local, oidc, cfAccess, disabled: noLoginSrc !== null, sessionSecret },
    },
    sources: {
      local: localSrc,
      oidc: oidcSrc,
      cfAccess: cfSrc,
      noLogin: noLoginSrc,
      sessionSecret: secretSrc,
      instances: instanceSources,
      companions: companions.sources,
    },
    warnings,
    authWarnings,
    backupWarnings: backups.warnings,
    companionWarnings,
    tokenWarnings: tokens.warnings,
    siteWarnings: sites.warnings,
  };
}

// Microsoft Entra ID (global and national clouds) sends no email_verified.
export function isEntraIssuer(issuer: string): boolean {
  try {
    return /(^|\.)microsoftonline\.(com|us|cn)$/.test(new URL(issuer).hostname);
  } catch {
    return false;
  }
}

export function hasSignIn(cfg: AppConfig): boolean {
  const a = cfg.auth;
  return Boolean(a.local || a.oidc || a.cfAccess || a.disabled);
}
