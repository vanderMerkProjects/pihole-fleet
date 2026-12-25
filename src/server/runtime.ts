// Owns what can change while the app runs: the stored settings (Sign-in,
// Instances, Backup settings and Unbound & dnsdist settings pages, first-run
// setup) and the app built from them.
//
//  - No sign-in method anywhere and no stored settings yet: setup mode (see
//    admin/setup.ts) until someone with the setup code finishes it.
//  - A sign-in change replaces only the Auth (sessions are kept).
//  - An instance or backup settings change rebuilds fleet, sync and backups,
//    but only while nothing is running on the fleet.
//  - A companion change only reconfigures the companion monitor.

import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { hash, verify } from '@node-rs/argon2';
import type { Express } from 'express';
import type { JWTVerifyGetKey } from 'jose';
import type {
  AuthSettingsView,
  BackupDestinationFields,
  BackupDestinationInput,
  BackupPolicyInput,
  BackupSettingsView,
  CfAccessInput,
  CompanionAuthFields,
  CompanionEndpointInput,
  CompanionSettingsView,
  CompanionTargetFields,
  CompanionTargetInput,
  InstanceInput,
  InstanceView,
  LocalLoginInput,
  OidcInput,
  PrometheusStatusView,
  OidcSettingsView,
  SiteSettingsInput,
  SiteSettingsView,
  SyncJobView,
} from '../shared/types.js';
import { AdminError, type AdminApi, type ChangedBy } from './admin/api.js';
import { emptySettings, hasSignIn, type Merged, mergeSettings, SettingsFile, type StoredSettings } from './admin/settings.js';
import { createSetupApp, newSetupCode, type SetupChoice } from './admin/setup.js';
import { type BuiltApp, createApp } from './app.js';
import { AuditLog } from './audit.js';
import type { DestinationConfig, StoredBackups } from './backups/config.js';
import { createDestination } from './backups/service.js';
import { CfAccessVerifier } from './auth/cfaccess.js';
import {
  type CompanionEndpoint,
  type StoredCompanionEndpoint,
  type StoredCompanions,
  type StoredCompanionTarget,
  storedEndpoint,
  storedTarget,
} from './companions/config.js';
import { CompanionMonitor } from './companions/monitor.js';
import { type StoredToken, TokenStore, newToken, tokenRevision } from './api/tokens.js';
import { addedAccess, type ApiTokenCreated, type ApiTokenInput, type ApiTokenSettingsView, type ApiTokenUpdate, type TokenAccess } from '../shared/api.js';
import { Prometheus } from './companions/prometheus.js';
import { OidcTestStaleError, type OidcTestHooks } from './auth/index.js';
import { VersionChecker } from './version.js';
import type { AuthMethod, Session } from './auth/session.js';
import { exposureWarnings, type Via } from './auth/warnings.js';
import {
  allowlistValue,
  type AppConfig,
  type InstanceConfig,
  normalizeTeamDomain,
  normalizeUrl,
  type OidcConfig,
  validateConfig,
} from './config.js';
import { PiholeClient } from './pihole/client.js';
import { validateCron } from './schedule.js';
import { duplicate, newSiteId, type StoredSites } from './sites.js';
import { own, setOwn } from '../shared/safe.js';
import { Store } from './store.js';

export interface RuntimeOptions {
  // Fixed setup code (tests); normally a random one is printed in the log.
  setupCode?: string;
  cfJwks?: JWTVerifyGetKey;
  log?: (line: string) => void;
}

// Refusal to start, with the reasons.
export class StartupError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join('\n'));
  }
}

// Settings that only remember the original site (see start): nothing the
// first-run setup would overwrite.
const onlySites = (s: StoredSettings): boolean =>
  isDeepStrictEqual({ ...s, sites: undefined }, { ...emptySettings(), sessionSecret: s.sessionSecret, sites: undefined });

function oidcView(c: OidcConfig): OidcSettingsView {
  return {
    issuer: c.issuer,
    clientId: c.clientId,
    clientSecretSet: Boolean(c.clientSecret),
    scopes: c.scopes,
    label: c.label,
    allowedEmails: [...c.allowedEmails],
    allowedGroups: [...c.allowedGroups],
    groupsClaim: c.groupsClaim,
    acceptStringEmailVerified: c.acceptStringEmailVerified,
    allowlistClaim: c.allowlistClaim,
  };
}

const sitesText = (sites: TokenAccess['sites']) => (sites === 'all' ? 'all' : sites.join(', '));
const accessText = (a: TokenAccess) =>
  [a.scopes.length ? `scopes: ${a.scopes.join(', ')}` : '', a.sites.length ? `sites: ${sitesText(a.sites)}` : ''].filter(Boolean).join('; ');

// "All" includes sites added later. Only a token that manages sites needs
// that; any other names its sites. Returns whether this one manages them.
function checkTokenSites(input: { scopes: TokenAccess['scopes']; sites?: TokenAccess['sites'] | undefined }): boolean {
  const manages = input.scopes.includes('sites');
  if (manages && Array.isArray(input.sites)) throw new AdminError(400, 'A token with the Sites scope must be for all sites');
  if (!manages && input.sites === 'all') throw new AdminError(400, 'Name the sites: only a token with the Sites scope is for all sites');
  return manages;
}

export class Runtime implements AdminApi {
  private handler: Express;
  private built: BuiltApp | null = null;
  private merged: Merged;
  private pendingOidc: { config: OidcConfig; hash: string; by: string } | null = null;
  // Settings changes run one at a time.
  private serial: Promise<unknown> = Promise.resolve();
  readonly audit: AuditLog;
  readonly setupCode: string | null;
  // Outlives app rebuilds, with the stats history it keeps.
  private readonly companions: CompanionMonitor;
  // Outlives app rebuilds; replaced in place, so a removed token stops at once.
  private readonly tokens: TokenStore;

  private readonly version: VersionChecker;

  private constructor(
    private readonly envCfg: AppConfig,
    private readonly file: SettingsFile | null,
    private stored: StoredSettings | null,
    private readonly opts: RuntimeOptions
  ) {
    this.version = new VersionChecker(envCfg.build);
    this.audit = new AuditLog(envCfg.limits.auditLogSize);
    this.merged = mergeSettings(envCfg, stored);
    // With the stored endpoints too.
    this.companions = new CompanionMonitor(this.merged.cfg.companions);
    this.tokens = new TokenStore(this.merged.cfg.apiTokens);
    for (const w of this.merged.warnings) this.log(`settings: ${w}`);
    if (hasSignIn(this.merged.cfg)) for (const w of exposureWarnings(this.merged.cfg)) this.log(`sign-in: ${w}`);
    if (!hasSignIn(this.merged.cfg)) {
      this.setupCode = opts.setupCode ?? newSetupCode();
      this.handler = createSetupApp(this.merged.cfg, this.setupCode, (choice) => this.completeSetup(choice));
    } else {
      this.setupCode = null;
      this.handler = this.build();
    }
  }

  static async start(envCfg: AppConfig, opts: RuntimeOptions = {}): Promise<Runtime> {
    const file = envCfg.dataDir ? new SettingsFile(envCfg.dataDir) : null;
    let stored: StoredSettings | null = null;
    if (file) {
      try {
        stored = await file.read();
      } catch (err) {
        throw new StartupError([
          `${err instanceof Error ? err.message : String(err)}. Fix or remove it (removing it starts the first-run setup again).`,
        ]);
      }
    }
    const merged = mergeSettings(envCfg, stored);
    const problems = validateConfig(merged.cfg, { managed: file !== null });
    if (!hasSignIn(merged.cfg) && file) {
      if (stored && !onlySites(stored)) {
        problems.push(`${file.path} has no sign-in method. Set ADMIN_PASSWORD_HASH (or another method) to get back in.`);
      } else {
        // Setup stores its result here: check now that it can.
        try {
          await Store.open(envCfg.dataDir as string);
        } catch (err) {
          problems.push(`DATA_DIR ${envCfg.dataDir ?? ''} is not writable, so the first-run setup can't be saved: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    if (problems.length) throw new StartupError(problems);
    // Sites from the config file: remember which one is the original, so a
    // later change of the default there moves no jobs, backups or tokens.
    const base = envCfg.sitesBase;
    if (file && base.list.length && !base.original && !stored?.sites?.original) {
      const next = structuredClone(stored ?? emptySettings());
      next.sites = { ...(next.sites ?? { list: [], assigned: {} }), original: merged.cfg.sites.originalId };
      try {
        await file.write(next);
        stored = next;
      } catch (err) {
        (opts.log ?? console.log)(`settings: could not save the original site: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return new Runtime(envCfg, file, stored, opts);
  }

  private log(line: string): void {
    (this.opts.log ?? console.log)(line);
  }

  get mode(): 'setup' | 'running' {
    return this.built ? 'running' : 'setup';
  }

  get config(): AppConfig {
    return this.merged.cfg;
  }

  get app(): BuiltApp | null {
    return this.built;
  }

  readonly handle = (req: IncomingMessage, res: ServerResponse): void => {
    this.handler(req, res);
  };

  // ── Building ──────────────────────────────────────────────────────────────

  private readonly oidcHooks: OidcTestHooks = {
    pending: () => (this.pendingOidc ? { config: this.pendingOidc.config, hash: this.pendingOidc.hash } : null),
    promote: (h, user, keep) => this.promoteOidc(h, user, keep),
  };

  private build(): Express {
    const previous = this.built;
    this.built = createApp(this.merged.cfg, {
      cfJwks: this.opts.cfJwks,
      audit: this.audit,
      sessions: previous?.auth().sessions,
      admin: this.file ? this : undefined,
      oidcTest: this.file ? this.oidcHooks : undefined,
      companions: this.companions,
      tokens: this.tokens,
      version: this.version,
    });
    this.handler = this.built.app;
    return this.built.app;
  }

  async stop(): Promise<void> {
    this.companions.stop();
    const b = this.built;
    if (!b) return;
    b.sync.stop();
    b.backups.stop();
    // Let a running sync, settings change or rolling restart finish first.
    await Promise.race([b.fleet.exclusive(async () => undefined), new Promise((r) => setTimeout(r, 120_000))]);
    await Promise.race([b.fleet.logoutAll(), new Promise((r) => setTimeout(r, 5000))]);
  }

  private queue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.serial.then(fn);
    this.serial = run.catch(() => undefined);
    return run;
  }

  private async completeSetup(choice: SetupChoice): Promise<void> {
    await this.queue(async () => {
      if (this.built || !this.file) throw new Error('Setup is not available');
      const next = structuredClone(this.stored ?? emptySettings());
      if (choice.mode === 'password') {
        next.auth.local = { username: choice.username, passwordHash: await hash(choice.password) };
      } else {
        next.auth.noLogin = true;
      }
      const merged = mergeSettings(this.envCfg, next);
      invalid(merged);
      await this.file.write(next);
      this.stored = next;
      this.merged = merged;
      this.build();
      this.audit.record(choice.mode === 'password' ? choice.username : 'anonymous', 'setup', choice.mode === 'password' ? 'local login' : 'no login', []);
      this.log(`setup complete: ${choice.mode === 'password' ? 'local login' : 'no login'}`);
    });
  }

  // ── Sign-in ───────────────────────────────────────────────────────────────

  private requireFile(): SettingsFile {
    if (!this.file) throw new AdminError(404, 'Settings can only be changed in the app when DATA_DIR is set');
    return this.file;
  }

  private fromEnv(source: 'env' | 'app' | null, label: string): void {
    if (source === 'env') {
      throw new AdminError(409, `${label} is set in the environment or config file; change it there`);
    }
  }

  // Applies a change to the stored sign-in settings, refusing one that would
  // leave no way to sign in. Only the Auth is replaced. Sessions of methods
  // that are now off are dropped (so they can't come back if the method is
  // added again), and so are those of `revoke`, except the session `keep`.
  private changeAuth(
    change: (auth: StoredSettings['auth']) => void,
    user: string,
    action: string,
    detail: string,
    signOut: { revoke: AuthMethod[]; keep?: Session | null } = { revoke: [] }
  ): Promise<void> {
    return this.queue(async () => {
      const file = this.requireFile();
      const next = structuredClone(this.stored ?? emptySettings());
      change(next.auth);
      const merged = mergeSettings(this.envCfg, next);
      if (!hasSignIn(merged.cfg)) {
        throw new AdminError(400, 'That would leave no way to sign in. Set up another sign-in method first.');
      }
      invalid(merged);
      await file.write(next);
      this.stored = next;
      this.merged = merged;
      this.built?.replaceAuth(merged.cfg);
      const sessions = this.built?.auth().sessions;
      if (sessions) {
        const a = merged.cfg.auth;
        if (!a.local) sessions.revokeMethod('local');
        if (!a.oidc) sessions.revokeMethod('oidc');
        if (!a.disabled) sessions.revokeMethod('none');
        for (const m of signOut.revoke) sessions.revokeMethod(m, signOut.keep);
      }
      this.audit.record(user, action, detail, []);
    });
  }

  async authView(cfToken: string | undefined, via?: Via): Promise<AuthSettingsView> {
    const { cfg, sources } = this.merged;
    const a = cfg.auth;
    const cf = this.built?.auth().cf;
    return {
      redirectUri: `${cfg.baseUrl}/auth/oidc/callback`,
      baseUrlIsDefault: this.envCfg.baseUrl === `http://localhost:${this.envCfg.port}`,
      local: { source: sources.local, username: a.local?.username ?? null },
      oidc: {
        source: sources.oidc,
        settings: a.oidc ? oidcView(a.oidc) : null,
        pending: this.pendingOidc ? oidcView(this.pendingOidc.config) : null,
      },
      cfAccess: {
        source: sources.cfAccess,
        teamDomain: a.cfAccess?.teamDomain ?? null,
        aud: a.cfAccess?.aud ?? null,
        viaAccessNow: Boolean(cf && (await cf.verify(cfToken))),
      },
      noLogin: { source: sources.noLogin },
      warnings: [...exposureWarnings(cfg, via), ...this.merged.authWarnings],
    };
  }

  async saveLocal(input: LocalLoginInput, session: Session): Promise<void> {
    this.fromEnv(this.merged.sources.local, 'Local login');
    const existing = this.stored?.auth.local;
    if (!existing && !input.password) throw new AdminError(400, 'Choose a password');
    if (existing && input.password && session.m === 'local') {
      const ok = input.currentPassword ? await verify(existing.passwordHash, input.currentPassword).catch(() => false) : false;
      if (!ok) throw new AdminError(403, 'The current password is wrong');
    }
    const passwordHash = input.password ? await hash(input.password) : (existing?.passwordHash ?? '');
    await this.changeAuth(
      (auth) => {
        auth.local = { username: input.username, passwordHash };
        delete auth.noLogin;
      },
      session.u,
      'signin.local',
      input.password ? 'password set' : 'username changed',
      { revoke: ['local'], keep: session }
    );
  }

  async removeLocal(session: Session): Promise<void> {
    this.fromEnv(this.merged.sources.local, 'Local login');
    await this.changeAuth((auth) => { delete auth.local; }, session.u, 'signin.local.remove', 'local login removed');
  }

  async saveOidc(input: OidcInput, session: Session): Promise<void> {
    this.fromEnv(this.merged.sources.oidc, 'Single sign-on');
    if (input.allowedEmails.length === 0 && input.allowedGroups.length === 0 && !input.allowEveryone) {
      throw new AdminError(400, 'Add allowed accounts or groups, or choose to allow everyone the provider signs in');
    }
    // A secret left empty keeps the one of the settings being edited: the
    // ones waiting for a test, otherwise the active ones.
    const clientSecret = input.clientSecret ?? this.pendingOidc?.config.clientSecret ?? this.stored?.auth.oidc?.clientSecret;
    if (!clientSecret) throw new AdminError(400, 'Enter the client secret');
    const config: OidcConfig = {
      issuer: input.issuer.replace(/\/+$/, ''),
      clientId: input.clientId,
      clientSecret,
      scopes: input.scopes,
      label: input.label,
      allowedEmails: input.allowedEmails.map((v) => allowlistValue(input.allowlistClaim, v)),
      allowedGroups: input.allowedGroups,
      groupsClaim: input.groupsClaim,
      acceptStringEmailVerified: input.acceptStringEmailVerified,
      allowlistClaim: input.allowlistClaim,
    };
    const h = createHash('sha256').update(JSON.stringify(config)).digest('hex');
    this.pendingOidc = { config, hash: h, by: session.u };
    this.audit.record(session.u, 'signin.oidc.pending', `waiting for a test sign-in (${config.issuer})`, []);
  }

  cancelOidc(): void {
    this.pendingOidc = null;
  }

  private async promoteOidc(h: string, user: string, keep: Session | null): Promise<void> {
    const pending = this.pendingOidc;
    if (!pending || pending.hash !== h) throw new OidcTestStaleError();
    await this.changeAuth(
      (auth) => {
        // Checked again once it is this change's turn: settings saved while
        // earlier changes were being written replace the tested ones.
        if (this.pendingOidc?.hash !== h) throw new OidcTestStaleError();
        auth.oidc = pending.config;
        delete auth.noLogin;
      },
      pending.by,
      'signin.oidc',
      `switched on after a test sign-in as ${user}`,
      // The allowlist may have changed: other SSO sessions sign in again.
      { revoke: ['oidc'], keep }
    );
    if (this.pendingOidc?.hash === h) this.pendingOidc = null;
  }

  async removeOidc(session: Session): Promise<void> {
    this.fromEnv(this.merged.sources.oidc, 'Single sign-on');
    this.pendingOidc = null;
    await this.changeAuth((auth) => { delete auth.oidc; }, session.u, 'signin.oidc.remove', 'single sign-on removed');
  }

  async saveCfAccess(input: CfAccessInput, cfToken: string | undefined, session: Session): Promise<void> {
    this.fromEnv(this.merged.sources.cfAccess, 'Cloudflare Access');
    const teamDomain = normalizeTeamDomain(input.teamDomain);
    const user = await new CfAccessVerifier(teamDomain, input.aud, this.opts.cfJwks).verify(cfToken);
    if (!user) {
      throw new AdminError(
        400,
        "This request didn't come through Cloudflare Access with these settings. Open the app through its Access URL, check the team domain and AUD tag, and try again."
      );
    }
    await this.changeAuth(
      (auth) => {
        auth.cfAccess = { teamDomain, aud: input.aud };
        delete auth.noLogin;
      },
      session.u,
      'signin.cfaccess',
      `switched on (verified as ${user})`
    );
  }

  async removeCfAccess(session: Session): Promise<void> {
    this.fromEnv(this.merged.sources.cfAccess, 'Cloudflare Access');
    await this.changeAuth((auth) => { delete auth.cfAccess; }, session.u, 'signin.cfaccess.remove', 'Cloudflare Access removed');
  }

  async setNoLogin(enabled: boolean, session: Session): Promise<void> {
    this.fromEnv(this.merged.sources.noLogin, 'No login');
    const s = this.merged.sources;
    if (enabled && (s.local === 'env' || s.oidc === 'env' || s.cfAccess === 'env')) {
      throw new AdminError(409, 'A sign-in method is set in the environment or config file, so sign-in cannot be switched off here');
    }
    // Switching sign-in off removes the stored methods in the same step:
    // removing the last one on its own is refused.
    await this.changeAuth(
      (auth) => {
        if (enabled) {
          delete auth.local;
          delete auth.oidc;
          delete auth.cfAccess;
          auth.noLogin = true;
        } else {
          delete auth.noLogin;
        }
      },
      session.u,
      'signin.nologin',
      enabled ? 'no login switched on' : 'no login switched off'
    );
    if (enabled) this.pendingOidc = null;
  }

  // ── Instances ─────────────────────────────────────────────────────────────

  instances(): InstanceView[] {
    return this.merged.cfg.instances.map((i) => ({
      name: i.name,
      url: i.url,
      insecureTls: i.insecureTls,
      dnsAddress: i.dnsAddress ?? null,
      source: this.merged.sources.instances.get(i.name) ?? 'env',
      passwordSet: Boolean(i.password),
      site: this.merged.cfg.sites.of(i.name),
      siteFixed: this.envCfg.sitesBase.assigned.has(i.name),
    }));
  }

  private instanceConfig(input: InstanceInput, existing?: InstanceConfig): InstanceConfig {
    const dns = input.dnsAddress?.trim();
    return {
      name: input.name.trim(),
      url: normalizeUrl(input.url),
      password: input.password ?? existing?.password ?? '',
      insecureTls: input.insecureTls,
      ...(dns ? { dnsAddress: dns } : {}),
    };
  }

  // Signs in to the Pi-hole and reads its blocking state, then signs out
  // again (Pi-hole allows only a few API sessions).
  private async probe(cfg: InstanceConfig): Promise<void> {
    const client = new PiholeClient(cfg, { timeoutMs: this.envCfg.requestTimeoutMs, concurrency: 1 });
    try {
      await client.getBlocking();
    } catch (err) {
      throw new AdminError(400, err instanceof Error ? err.message : String(err));
    } finally {
      await client.logout();
    }
  }

  private storedInstance(name: string): InstanceConfig | undefined {
    return this.stored?.instances.find((i) => i.name === name);
  }

  async testInstance(input: InstanceInput): Promise<void> {
    await this.probe(this.instanceConfig(input, this.storedInstance(input.name)));
  }

  async addInstance(input: InstanceInput, session: Session): Promise<void> {
    const cfg = this.instanceConfig(input);
    if (this.merged.sources.instances.has(cfg.name)) throw new AdminError(409, `There already is an instance named "${cfg.name}"`);
    this.siteForNew(input.site);
    await this.probe(cfg);
    await this.changeFleet(
      (next) => {
        const site = this.siteForNew(input.site);
        if (site !== null) {
          const sites = this.withSites(next);
          setOwn(sites.assigned, cfg.name, site);
        }
        // Checked again here: another add may have finished while this one was testing.
        if (this.merged.sources.instances.has(cfg.name)) throw new AdminError(409, `There already is an instance named "${cfg.name}"`);
        next.instances = [...next.instances, cfg];
      },
      session.u,
      'instances.add',
      cfg.name
    );
  }

  async updateInstance(name: string, input: InstanceInput, session: Session): Promise<void> {
    if (this.merged.sources.instances.get(name) === 'env') {
      throw new AdminError(409, `"${name}" is set in the environment or config file; change it there`);
    }
    const existing = this.storedInstance(name);
    if (!existing) throw new AdminError(404, `Unknown instance "${name}"`);
    if (input.name.trim() !== name) {
      throw new AdminError(400, 'An instance keeps its name (sync jobs and backups refer to it). Add a new one instead.');
    }
    if (input.site !== undefined && input.site !== this.merged.cfg.sites.of(name)) {
      throw new AdminError(400, 'Move the instance to another site separately.');
    }
    const cfg = this.instanceConfig(input, existing);
    await this.probe(cfg);
    await this.changeFleet(
      (next) => {
        if (!next.instances.some((i) => i.name === name)) throw new AdminError(404, `Unknown instance "${name}"`);
        next.instances = next.instances.map((i) => (i.name === name ? cfg : i));
      },
      session.u,
      'instances.update',
      name
    );
  }

  async removeInstance(name: string, session: Session): Promise<void> {
    if (this.merged.sources.instances.get(name) === 'env') {
      throw new AdminError(409, `"${name}" is set in the environment or config file; remove it there`);
    }
    if (!this.storedInstance(name)) throw new AdminError(404, `Unknown instance "${name}"`);
    await this.changeFleet(
      (next) => {
        next.instances = next.instances.filter((i) => i.name !== name);
        // A backup selection naming it would otherwise back up a missing instance.
        const chosen = next.backups?.instances;
        if (next.backups && chosen?.includes(name)) {
          const rest = chosen.filter((n) => n !== name);
          if (rest.length) next.backups.instances = rest;
          else delete next.backups.instances;
        }
        // Another instance of this name must not end up in its site unasked.
        if (next.sites) next.sites.assigned = Object.fromEntries(Object.entries(next.sites.assigned).filter(([n]) => n !== name));
      },
      session.u,
      'instances.remove',
      name
    );
  }

  // ── Sites ─────────────────────────────────────────────────────────────────

  siteSettings(): SiteSettingsView {
    const { sites } = this.merged.cfg;
    const base = this.envCfg.sitesBase;
    return {
      sites: sites.list.map((s) => ({
        id: s.id,
        name: s.name,
        source: s.source,
        instances: sites.members(s.id),
        removable: this.siteInUse(s.id) === null,
      })),
      default: sites.defaultId,
      original: sites.originalId,
      originalFixed: base.original !== undefined,
      defaultFixed: base.default !== undefined,
      compareAcross: sites.compareAcross,
      compareFixed: base.compareAcross !== undefined,
      warnings: [...this.merged.siteWarnings],
    };
  }

  // Why a site can't be removed; null when it can.
  private siteInUse(id: string): string | null {
    const { sites, apiTokens } = this.merged.cfg;
    const site = sites.list.find((s) => s.id === id);
    if (site?.source === 'env') return 'This site is set in the config file; remove it there';
    if (sites.members(id).length) return 'Move or remove its instances first';
    if (id === sites.defaultId) return 'This is the default site: choose another one first';
    if (id === sites.originalId) return 'Sync jobs, backup selections and API tokens that name no site belong to this one. Rename it instead';
    const token = apiTokens.find((t) => Array.isArray(t.sites) && t.sites.includes(id));
    return token ? `API token "${token.name}" is for this site: change or remove the token first` : null;
  }

  // The stored sites to change, with what was implied until now written down:
  // the single site, its instances, and what belongs to it. Otherwise a second
  // site would leave them without one.
  private withSites(next: StoredSettings): StoredSites {
    const { sites } = this.merged.cfg;
    const stored: StoredSites = next.sites ?? { list: [], assigned: {} };
    for (const s of sites.list) {
      if (s.source === 'app' && !stored.list.some((x) => x.id === s.id)) stored.list.push({ id: s.id, name: s.name });
    }
    for (const i of this.merged.cfg.instances) {
      const site = sites.of(i.name);
      if (site !== null && !this.envCfg.sitesBase.assigned.has(i.name) && own(stored.assigned, i.name) === undefined) {
        setOwn(stored.assigned, i.name, site);
      }
    }
    stored.default ??= sites.defaultId;
    stored.original ??= sites.originalId;
    next.sites = stored;
    return stored;
  }

  // The site for a new instance: must be chosen once there are several. Null
  // while there is only one, which needs no choice.
  private siteForNew(site: string | undefined): string | null {
    const { sites } = this.merged.cfg;
    if (site !== undefined) return this.knownSite(site);
    if (sites.several) throw new AdminError(400, 'Choose the site this instance belongs to');
    return null;
  }

  private knownSite(id: string): string {
    if (!this.merged.cfg.sites.list.some((s) => s.id === id)) throw new AdminError(404, `Unknown site "${id}"`);
    return id;
  }

  private changeSites(change: (sites: StoredSites, jobs: SyncJobView[]) => void, by: ChangedBy, action: string, detail: string): Promise<void> {
    return this.changeFleet(
      (next, jobs) => {
        // The token may have been removed while this waited its turn.
        if (by.token && !this.tokens.managesSites(by.token)) throw new AdminError(403, 'This API token may no longer change sites');
        change(this.withSites(next), jobs);
      },
      by.u,
      action,
      detail
    );
  }

  private freeSiteName(name: string, except?: string): void {
    const others = this.merged.cfg.sites.list.filter((s) => s.id !== except);
    if (duplicate([...others, { id: except ?? newSiteId(name, others.map((s) => s.id)), name }])) {
      throw new AdminError(409, `There already is a site named "${name}"`);
    }
  }

  async addSite(name: string, by: ChangedBy): Promise<string> {
    let id = '';
    await this.changeSites(
      (sites) => {
        this.freeSiteName(name);
        // Ids of tokens too: a new site must not fall within an old limit.
        const { cfg } = this.merged;
        // And names, which must not equal another site's id.
        const taken = [...cfg.sites.list, ...sites.list].flatMap((s) => [s.id, s.name.toLowerCase()]);
        const named = cfg.apiTokens.flatMap((t) => (Array.isArray(t.sites) ? t.sites : []));
        const assigned = Object.values(sites.assigned);
        id = newSiteId(name, [...taken, ...named, ...assigned, cfg.sites.originalId]);
        sites.list.push({ id, name });
      },
      by,
      'sites.add',
      name
    );
    return id;
  }

  async renameSite(id: string, name: string, by: ChangedBy): Promise<void> {
    this.knownSite(id);
    if (this.envCfg.sitesBase.list.some((s) => s.id === id)) throw new AdminError(409, 'This site is set in the config file; change it there');
    await this.changeSites(
      (sites) => {
        this.freeSiteName(name, id);
        const site = sites.list.find((s) => s.id === id);
        if (!site) throw new AdminError(404, `Unknown site "${id}"`);
        site.name = name;
      },
      by,
      'sites.rename',
      `${id}: ${name}`
    );
  }

  async removeSite(id: string, by: ChangedBy): Promise<void> {
    await this.changeSites(
      (sites) => {
        this.knownSite(id);
        const problem = this.siteInUse(id);
        if (problem) throw new AdminError(409, problem);
        sites.list = sites.list.filter((s) => s.id !== id);
      },
      by,
      'sites.remove',
      id
    );
  }

  // A job that lists no instances writes to all of its source's site: moving
  // the source would point it at another site's Pi-holes.
  private assertNoImpliedJob(jobs: SyncJobView[], instance: string): void {
    const job = jobs.find((j) => j.mode !== 'two-way' && j.source === instance && !j.instances.length);
    if (job) {
      throw new AdminError(409, `The sync job "${job.name}" copies from "${instance}" to all instances of its site. Choose that job's instances first`);
    }
  }

  async setInstanceSite(instance: string, site: string, by: ChangedBy): Promise<void> {
    if (this.envCfg.sitesBase.assigned.has(instance)) {
      throw new AdminError(409, `The site of "${instance}" is set in the config file; change it there`);
    }
    await this.changeSites(
      (sites, jobs) => {
        if (this.merged.cfg.sites.of(instance) !== site) this.assertNoImpliedJob(jobs, instance);
        if (!this.merged.sources.instances.has(instance)) throw new AdminError(404, `Unknown instance "${instance}"`);
        setOwn(sites.assigned, instance, this.knownSite(site));
      },
      by,
      'sites.assign',
      `${instance} → ${site}`
    );
  }

  async saveSiteSettings(input: SiteSettingsInput, by: ChangedBy): Promise<void> {
    const base = this.envCfg.sitesBase;
    if (input.default !== undefined && base.default !== undefined) {
      throw new AdminError(409, 'The default site is set in the config file; change it there');
    }
    if (input.compareAcross !== undefined && base.compareAcross !== undefined) {
      throw new AdminError(409, 'Comparing sites with each other is set in the config file; change it there');
    }
    await this.changeSites(
      (sites) => {
        const { list, originalId } = this.merged.cfg.sites;
        if (input.default !== undefined) {
          sites.default = this.knownSite(input.default);
          if (!list.some((s) => s.id === originalId)) {
            // Gives tokens and backups that name no site another one's Pi-holes.
            if (by.token) {
              throw new AdminError(409, 'The site that existed first is gone. Choosing the default site now also gives the new one what belonged to it, so do that on the Pi-hole instances page.');
            }
            sites.original = input.default;
          }
        }
        if (input.compareAcross !== undefined) sites.compareAcross = input.compareAcross;
      },
      by,
      'sites.settings',
      'default site and comparison'
    );
  }

  // ── Backup settings ───────────────────────────────────────────────────────

  backupSettings(): BackupSettingsView {
    const b = this.merged.cfg.backups;
    const live = this.built?.backups.destinations ?? [];
    const src = b.sources;
    return {
      destinations: b.destinations.map((d) => {
        const source = src.destinations.get(d.id) ?? 'env';
        return {
          id: d.id,
          type: d.type,
          source,
          target: live.find((x) => x.id === d.id)?.describe() ?? '',
          fields: source === 'app' ? destinationFields(d) : null,
        };
      }),
      schedule: { source: src.schedule, value: b.schedule },
      instances: { source: src.instances, value: [...b.instances], effective: b.instances.length ? [...b.instances] : this.merged.cfg.sites.implied() },
      retention: {
        keepLast: { source: src.retention.keepLast, value: b.retention.keepLast },
        keepDays: { source: src.retention.keepDays, value: b.retention.keepDays ?? null },
        keepPreSync: { source: src.retention.keepPreSync, value: b.retention.keepPreSync },
      },
      builtIn: {
        available: this.envCfg.backupsBase.destinations.length === 0 && this.envCfg.backupsBase.defaultLocal !== null,
        enabled: src.destinations.get('local') === 'default',
      },
      encryption: Boolean(b.passphrase),
      warnings: [...this.merged.backupWarnings],
    };
  }

  private storedDestination(id: string): StoredDestination | undefined {
    return this.stored?.backups?.destinations.find((d) => d.id === id);
  }

  // The destination to store for this input. Credentials left out are taken
  // from `existing` while it is of the same type on the same server (a WebDAV
  // password also only for the same user), so they never go anywhere else.
  private destinationConfig(input: BackupDestinationInput, existing?: StoredDestination): StoredDestination {
    const id = input.id.trim();
    if (input.type === 'local') {
      const path = input.path.trim();
      if (!isAbsolute(path)) throw new AdminError(400, 'Use an absolute path (a folder inside the container)');
      return { id, type: 'local', path };
    }
    if (input.type === 's3') {
      const endpoint = input.endpoint?.trim().replace(/\/+$/, '');
      // The stored keys only for the same store: they sign every request.
      const prev = existing?.type === 's3' && sameStore(existing.endpoint, endpoint) ? existing : undefined;
      const accessKeyId = input.accessKeyId?.trim() || prev?.accessKeyId;
      const secretAccessKey = input.secretAccessKey || prev?.secretAccessKey;
      if (!accessKeyId || !secretAccessKey) throw new AdminError(400, 'Enter the access key ID and secret access key');
      return {
        id,
        type: 's3',
        ...(endpoint ? { endpoint } : {}),
        region: input.region.trim() || 'us-east-1',
        bucket: input.bucket.trim(),
        prefix: input.prefix.trim().replace(/^\/+|\/+$/g, ''),
        accessKeyId,
        secretAccessKey,
        forcePathStyle: input.forcePathStyle,
        insecureTls: input.insecureTls,
      };
    }
    const prev = existing?.type === 'webdav' && sameOrigin(existing.url, input.url) ? existing : undefined;
    const username = input.username?.trim() || undefined;
    // Without a username no credentials are sent, so a password would be stored for nothing.
    if (username === undefined && input.password !== undefined) throw new AdminError(400, 'Enter the username that goes with the password');
    const password = input.password ?? (username !== undefined && prev?.username === username ? prev.password : undefined);
    return {
      id,
      type: 'webdav',
      url: input.url.trim(),
      ...(username === undefined ? {} : { username }),
      ...(password === undefined ? {} : { password }),
      insecureTls: input.insecureTls,
    };
  }

  // Writes, lists and deletes a marker with these settings.
  private async probeDestination(d: StoredDestination): Promise<void> {
    try {
      await createDestination(d).probe();
    } catch (err) {
      let message = err instanceof Error ? err.message : String(err);
      // A storage error may echo a credential back.
      for (const secret of destinationSecrets(d)) message = message.split(secret).join('…');
      throw new AdminError(400, `Could not write to this destination: ${message}`);
    }
  }

  async testBackupDestination(input: BackupDestinationInput, id?: string): Promise<void> {
    await this.probeDestination(this.destinationConfig(input, id ? this.storedDestination(id) : undefined));
  }

  async addBackupDestination(input: BackupDestinationInput, session: Session): Promise<void> {
    const d = this.destinationConfig(input);
    const taken = () => this.merged.cfg.backups.sources.destinations.has(d.id);
    if (taken()) throw new AdminError(409, `There already is a backup destination "${d.id}"`);
    await this.probeDestination(d);
    await this.changeFleet(
      (next) => {
        // Checked again: another add may have finished while this one was testing.
        if (taken()) throw new AdminError(409, `There already is a backup destination "${d.id}"`);
        next.backups = { ...next.backups, destinations: [...(next.backups?.destinations ?? []), d] };
      },
      session.u,
      'backups.destination.add',
      `${d.id} (${d.type})`
    );
  }

  private destinationFromEnv(id: string, verb: string): void {
    const source = this.merged.cfg.backups.sources.destinations.get(id);
    if (source === 'env') throw new AdminError(409, `"${id}" is set in the environment or config file; ${verb} it there`);
    if (source === 'default') throw new AdminError(409, `"${id}" is the built-in destination in DATA_DIR: turn it off instead`);
  }

  async updateBackupDestination(id: string, input: BackupDestinationInput, session: Session): Promise<void> {
    this.destinationFromEnv(id, 'change');
    const existing = this.storedDestination(id);
    if (!existing) throw new AdminError(404, `Unknown backup destination "${id}"`);
    if (input.id.trim() !== id) {
      throw new AdminError(400, 'A destination keeps its id (sync jobs refer to it). Add a new one instead.');
    }
    const d = this.destinationConfig(input, existing);
    await this.probeDestination(d);
    await this.changeFleet(
      (next) => {
        const list = next.backups?.destinations ?? [];
        if (!list.some((x) => x.id === id)) throw new AdminError(404, `Unknown backup destination "${id}"`);
        next.backups = { ...next.backups, destinations: list.map((x) => (x.id === id ? d : x)) };
      },
      session.u,
      'backups.destination.update',
      `${id} (${d.type})`
    );
  }

  async removeBackupDestination(id: string, session: Session): Promise<void> {
    this.destinationFromEnv(id, 'remove');
    if (!this.storedDestination(id)) throw new AdminError(404, `Unknown backup destination "${id}"`);
    await this.changeFleet(
      (next) => {
        const list = next.backups?.destinations ?? [];
        next.backups = { ...next.backups, destinations: list.filter((x) => x.id !== id) };
      },
      session.u,
      'backups.destination.remove',
      `${id} (backups stored there are kept)`
    );
  }

  async setBuiltInDestination(enabled: boolean, session: Session): Promise<void> {
    const builtIn = this.envCfg.backupsBase.defaultLocal;
    if (!builtIn || this.envCfg.backupsBase.destinations.length > 0) {
      throw new AdminError(409, 'There is no built-in destination: the environment or config file names the destinations (or sets BACKUP_DEFAULT_LOCAL=false)');
    }
    if (enabled && this.storedDestination(builtIn.id)) {
      throw new AdminError(409, `A destination added here is named "${builtIn.id}". Remove it first.`);
    }
    await this.changeFleet(
      (next) => {
        // Checked again: a destination by that name may have been added meanwhile.
        if (enabled && next.backups?.destinations.some((d) => d.id === builtIn.id)) {
          throw new AdminError(409, `A destination added here is named "${builtIn.id}". Remove it first.`);
        }
        const b: StoredBackups = { destinations: [], ...next.backups };
        if (enabled) delete b.builtIn;
        else b.builtIn = false;
        next.backups = b;
      },
      session.u,
      'backups.builtin',
      enabled ? 'built-in destination turned on' : 'built-in destination turned off (its backups are kept)'
    );
  }

  async saveBackupPolicy(input: BackupPolicyInput, session: Session): Promise<void> {
    const src = this.merged.cfg.backups.sources;
    const fixed = (source: string, label: string, given: unknown) => {
      if (given !== undefined && source === 'env') throw new AdminError(409, `The ${label} is set in the environment or config file; change it there`);
    };
    fixed(src.schedule, 'backup schedule', input.schedule);
    fixed(src.instances, 'instance selection', input.instances);
    fixed(src.retention.keepLast, 'retention (keep last)', input.retention?.keepLast);
    fixed(src.retention.keepDays, 'retention (keep days)', input.retention?.keepDays);
    fixed(src.retention.keepPreSync, 'retention (keep before sync)', input.retention?.keepPreSync);
    if (input.schedule?.type === 'cron') {
      const problem = validateCron(input.schedule.expression, input.schedule.timezone);
      if (problem) throw new AdminError(400, `Schedule: ${problem}`);
    }
    const refuseUnknown = () => {
      const known = new Set(this.merged.cfg.instances.map((i) => i.name));
      const unknown = (input.instances ?? []).filter((n) => !known.has(n));
      if (unknown.length) throw new AdminError(400, `Unknown instance: ${unknown.join(', ')}`);
    };
    refuseUnknown();
    await this.changeFleet(
      (next) => {
        // Checked again: an instance may have been removed meanwhile.
        refuseUnknown();
        const b: StoredBackups = { destinations: [], ...next.backups };
        if (input.schedule) b.schedule = input.schedule;
        if (input.instances) {
          if (input.instances.length) b.instances = [...input.instances];
          else delete b.instances;
        }
        const r = { ...b.retention };
        if (input.retention?.keepLast !== undefined) r.keepLast = input.retention.keepLast;
        if (input.retention?.keepPreSync !== undefined) r.keepPreSync = input.retention.keepPreSync;
        if (input.retention?.keepDays === null) delete r.keepDays;
        else if (input.retention?.keepDays !== undefined) r.keepDays = input.retention.keepDays;
        b.retention = r;
        next.backups = b;
      },
      session.u,
      'backups.settings',
      'schedule, instances and retention'
    );
  }

  // ── Companion settings ────────────────────────────────────────────────────

  companionSettings(): CompanionSettingsView {
    const c = this.merged.cfg.companions;
    const src = this.merged.sources.companions;
    const stored = this.stored?.companions;
    return {
      prometheus:
        c.prometheus && src.prometheus
          ? {
              source: src.prometheus,
              url: c.prometheus.url,
              fields: src.prometheus === 'app' && stored?.prometheus ? targetFields(stored.prometheus) : null,
            }
          : null,
      endpoints: c.endpoints.map((e) => {
        const source = src.endpoints.get(e.name) ?? 'env';
        const mine = source === 'app' ? stored?.endpoints.find((x) => x.name === e.name) : undefined;
        return {
          name: e.name,
          kind: e.kind,
          instances: [...e.instances],
          source,
          read: e.source.type,
          target: e.source.type === 'scrape' ? e.source.url : e.source.labels.map(([k, v]) => `${k}="${v}"`).join(', '),
          fields: mine
            ? mine.source.type === 'scrape'
              ? { type: 'scrape', ...targetFields(mine.source) }
              : { type: 'prometheus', labels: mine.source.labels.map(([k, v]) => [k, v]) }
            : null,
        };
      }),
      warnings: [...this.merged.companionWarnings],
    };
  }

  private storedCompanion(name: string): StoredCompanionEndpoint | undefined {
    return this.stored?.companions?.endpoints.find((e) => e.name === name);
  }

  // The endpoint to store for this input. Credentials left out are taken
  // from `existing` while it reads the same server with the same header or
  // user name, so they never go anywhere else.
  private companionConfig(input: CompanionEndpointInput, existing?: StoredCompanionEndpoint): StoredCompanionEndpoint {
    const known = new Set(this.merged.cfg.instances.map((i) => i.name));
    const unknown = input.instances.filter((n) => !known.has(n));
    if (unknown.length) throw new AdminError(400, `Unknown instance: ${unknown.join(', ')}`);
    const s = input.source;
    const prev = existing?.source.type === 'scrape' ? existing.source : undefined;
    return {
      name: input.name.trim(),
      kind: input.kind,
      instances: [...new Set(input.instances)],
      source: s.type === 'scrape' ? { type: 'scrape', ...targetConfig(s, prev) } : { type: 'prometheus', labels: s.labels.map(([k, v]) => [k.trim(), v]) },
    };
  }

  // Which Prometheus server is set (null: none), to tell whether it changed.
  private prometheusKey(): string | null {
    const p = this.merged.cfg.companions.prometheus;
    return p ? JSON.stringify([p.url, p.headers, p.insecureTls]) : null;
  }

  // Reads the endpoint once with these settings: it must answer with the
  // kind's metrics (a service that is down is fine). Returns the Prometheus
  // server it was read through, for a save to check it is still the same.
  private async probeCompanion(e: StoredCompanionEndpoint): Promise<string | null> {
    // Taken before the read: the server may change while it runs.
    const prometheus = this.merged.cfg.companions.prometheus;
    const server = this.prometheusKey();
    if (e.source.type === 'prometheus' && !prometheus) throw new AdminError(400, 'Set the Prometheus server first');
    const endpoint: CompanionEndpoint = storedEndpoint(e);
    const monitor = new CompanionMonitor({ prometheus, endpoints: [endpoint] });
    await monitor.scrapeAll();
    const view = (await monitor.list()).at(0);
    if (view?.state === 'error') throw new AdminError(400, `Could not read ${e.kind} stats with these settings: ${view.error ?? 'no answer'}`);
    return server;
  }

  async testCompanion(input: CompanionEndpointInput, name?: string): Promise<void> {
    await this.probeCompanion(this.companionConfig(input, name ? this.storedCompanion(name) : undefined));
  }

  async addCompanion(input: CompanionEndpointInput, session: Session): Promise<void> {
    const e = this.companionConfig(input);
    const taken = () => this.merged.sources.companions.endpoints.has(e.name) || this.storedCompanion(e.name) !== undefined;
    if (taken()) throw new AdminError(409, `There already is a companion named "${e.name}"`);
    const server = await this.probeCompanion(e);
    await this.changeCompanions(
      (next) => {
        // Checked again: another add may have finished while this one was testing.
        if (taken()) throw new AdminError(409, `There already is a companion named "${e.name}"`);
        this.refuseChangedPrometheus(e, server);
        next.endpoints = [...next.endpoints, e];
      },
      session.u,
      'companions.add',
      `${e.name} (${e.kind})`
    );
  }

  // The Prometheus server may have been changed or removed while the
  // endpoint was tested through it.
  private refuseChangedPrometheus(e: StoredCompanionEndpoint, testedWith: string | null): void {
    if (e.source.type === 'prometheus' && this.prometheusKey() !== testedWith) {
      throw new AdminError(409, 'The Prometheus server was changed meanwhile. Test the endpoint again.');
    }
  }

  private companionFromEnv(name: string, verb: string): void {
    if (this.merged.sources.companions.endpoints.get(name) === 'env') {
      throw new AdminError(409, `"${name}" is set in the environment or config file; ${verb} it there`);
    }
  }

  async updateCompanion(name: string, input: CompanionEndpointInput, session: Session): Promise<void> {
    this.companionFromEnv(name, 'change');
    const existing = this.storedCompanion(name);
    if (!existing) throw new AdminError(404, `Unknown companion "${name}"`);
    if (input.name.trim() !== name) {
      throw new AdminError(400, 'A companion keeps its name (its history goes with it). Add a new one instead.');
    }
    const e = this.companionConfig(input, existing);
    const server = await this.probeCompanion(e);
    await this.changeCompanions(
      (next) => {
        if (!next.endpoints.some((x) => x.name === name)) throw new AdminError(404, `Unknown companion "${name}"`);
        this.refuseChangedPrometheus(e, server);
        next.endpoints = next.endpoints.map((x) => (x.name === name ? e : x));
      },
      session.u,
      'companions.update',
      `${name} (${e.kind})`
    );
  }

  async removeCompanion(name: string, session: Session): Promise<void> {
    this.companionFromEnv(name, 'remove');
    if (!this.storedCompanion(name)) throw new AdminError(404, `Unknown companion "${name}"`);
    await this.changeCompanions(
      (next) => {
        next.endpoints = next.endpoints.filter((x) => x.name !== name);
      },
      session.u,
      'companions.remove',
      name
    );
  }

  private prometheusFromEnv(): void {
    if (this.merged.sources.companions.prometheus === 'env') {
      throw new AdminError(409, 'The Prometheus server is set in the environment or config file; change it there');
    }
  }

  private prometheusConfig(input: CompanionTargetInput): StoredCompanionTarget {
    return targetConfig(input, this.stored?.companions?.prometheus);
  }

  // Asks the server for `vector(1)`.
  private async probePrometheus(t: StoredCompanionTarget): Promise<void> {
    try {
      await new Prometheus(storedTarget(t), 10_000).check();
    } catch (err) {
      throw new AdminError(400, `Prometheus did not answer: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  prometheusStatus(): Promise<PrometheusStatusView | null> {
    return this.companions.prometheusStatus();
  }

  async testPrometheus(input: CompanionTargetInput): Promise<void> {
    this.prometheusFromEnv();
    await this.probePrometheus(this.prometheusConfig(input));
  }

  async savePrometheus(input: CompanionTargetInput, session: Session): Promise<void> {
    this.prometheusFromEnv();
    const t = this.prometheusConfig(input);
    await this.probePrometheus(t);
    await this.changeCompanions(
      (next) => {
        next.prometheus = t;
      },
      session.u,
      'companions.prometheus',
      t.url
    );
  }

  async removePrometheus(session: Session): Promise<void> {
    this.prometheusFromEnv();
    if (!this.stored?.companions?.prometheus) throw new AdminError(404, 'No Prometheus server is set here');
    await this.changeCompanions(
      (next) => {
        // Endpoints from the environment may rely on this server too.
        const users = this.merged.cfg.companions.endpoints.filter((e) => e.source.type === 'prometheus').map((e) => e.name);
        if (users.length) throw new AdminError(409, `These companions read from Prometheus: ${users.join(', ')}. Change or remove them first.`);
        delete next.prometheus;
      },
      session.u,
      'companions.prometheus.remove',
      'Prometheus server removed'
    );
  }

  // ── API tokens ───────────────────────────────────────────────────────────

  apiTokens(): ApiTokenSettingsView {
    return { tokens: this.tokens.views(), warnings: [...this.merged.tokenWarnings] };
  }

  async createApiToken(input: ApiTokenInput, session: Session): Promise<ApiTokenCreated> {
    const managesSites = checkTokenSites(input);
    // Written down, so the token still works after it adds a second site.
    const sites = managesSites ? 'all' : input.sites;
    const { token, sha256 } = newToken();
    const now = new Date();
    const stored: StoredToken = {
      name: input.name,
      scopes: [...input.scopes],
      sha256,
      created: now.toISOString(),
      createdBy: session.u,
      expires: input.expiresInDays === null ? null : new Date(now.getTime() + input.expiresInDays * 86_400_000).toISOString(),
      ...(sites === undefined ? {} : { sites: sites === 'all' ? 'all' : [...new Set(sites)] }),
    };
    await this.changeTokens(
      (list) => {
        if (sites === undefined) {
          if (this.merged.cfg.sites.list.length > 1) throw new AdminError(400, 'Choose the sites this token may use');
        } else if (sites !== 'all') {
          for (const id of sites) this.knownSite(id);
        }
        const key = input.name.toLowerCase();
        if (this.merged.cfg.apiTokens.some((t) => t.name.toLowerCase() === key) || list.some((t) => t.name.toLowerCase() === key)) {
          throw new AdminError(409, `There already is an API token named "${input.name}".`);
        }
        list.push(stored);
        return `${input.name} (${input.scopes.join(', ')}; sites: ${sitesText(this.tokenAccess(stored).sites)})`;
      },
      session.u,
      'token.create'
    );
    return { name: input.name, token };
  }

  // A token that names no site has the original one.
  private tokenAccess(t: StoredToken): TokenAccess {
    return { scopes: t.scopes, sites: t.sites ?? [this.merged.cfg.sites.originalId] };
  }

  // A stored token to change. Names are unique ignoring case.
  private storedToken(list: StoredToken[], name: string): StoredToken {
    // A config-file token wins over a stored one of the same name, so changing
    // the stored one would leave the token working as it did.
    if (this.envCfg.apiTokens.some((t) => t.name.toLowerCase() === name.toLowerCase())) {
      throw new AdminError(409, `API token "${name}" is set in the config file; change it there.`);
    }
    const token = list.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (!token) throw new AdminError(404, `There is no API token named "${name}".`);
    return token;
  }

  // The same, for a change of the token as the user saw it.
  private shownToken(list: StoredToken[], name: string, revision: string): StoredToken {
    const token = this.storedToken(list, name);
    if (tokenRevision(token) !== revision) {
      throw new AdminError(409, `API token "${token.name}" has changed since this page showed it. Close this and check it again.`);
    }
    return token;
  }

  async updateApiToken(name: string, input: ApiTokenUpdate, session: Session): Promise<void> {
    const managesSites = checkTokenSites(input);
    await this.changeTokens(
      (list) => {
        const token = this.shownToken(list, name, input.revision);
        const key = input.name.toLowerCase();
        if ([...this.envCfg.apiTokens, ...list.filter((t) => t !== token)].some((t) => t.name.toLowerCase() === key)) {
          throw new AdminError(409, `There already is an API token named "${input.name}".`);
        }
        const before = this.tokenAccess(token);
        let sites = managesSites ? 'all' : (input.sites ?? token.sites);
        // Without the Sites scope a token keeps the sites there are now, and
        // gets no new ones by itself.
        if (!managesSites && sites === 'all') sites = this.merged.cfg.sites.list.map((s) => s.id);
        if (Array.isArray(sites)) {
          sites = [...new Set(sites)];
          // One it already has may be gone by now.
          for (const id of sites) if (before.sites === 'all' || !before.sites.includes(id)) this.knownSite(id);
        }
        const from = token.name;
        token.name = input.name;
        token.scopes = [...input.scopes];
        if (sites !== undefined) token.sites = sites;
        const after = this.tokenAccess(token);
        const added = addedAccess(before, after);
        if (added && (!input.confirmed || addedAccess(input.confirmed, added))) {
          throw new AdminError(409, `This gives the token more access than was confirmed (${accessText(added)}). Check the change and confirm it.`);
        }
        return `${from === token.name ? from : `${from} → ${token.name}`}; scopes: ${before.scopes.join(', ')} → ${after.scopes.join(', ')}; sites: ${sitesText(before.sites)} → ${sitesText(after.sites)}`;
      },
      session.u,
      'token.update'
    );
  }

  async replaceApiToken(name: string, revision: string, session: Session): Promise<ApiTokenCreated> {
    const { token: value, sha256 } = newToken();
    let current = name;
    await this.changeTokens(
      (list) => {
        const token = this.shownToken(list, name, revision);
        if (token.expires && Date.parse(token.expires) <= Date.now()) {
          throw new AdminError(409, `API token "${token.name}" has expired, and a new value would be too. Make a new token instead.`);
        }
        current = token.name;
        token.sha256 = sha256;
        token.created = new Date().toISOString();
        token.createdBy = session.u;
        return `${token.name} (${accessText(this.tokenAccess(token))})`;
      },
      session.u,
      'token.replace'
    );
    return { name: current, token: value };
  }

  async removeApiToken(name: string, session: Session): Promise<void> {
    await this.changeTokens(
      (list) => {
        list.splice(list.indexOf(this.storedToken(list, name)), 1);
        return name;
      },
      session.u,
      'token.remove'
    );
  }

  // `change` returns what the activity log says about it.
  private changeTokens(change: (list: StoredToken[]) => string, user: string, action: string): Promise<void> {
    return this.queue(async () => {
      const file = this.requireFile();
      const next = structuredClone(this.stored ?? emptySettings());
      const list = next.apiTokens ?? [];
      const detail = change(list);
      next.apiTokens = list;
      const merged = mergeSettings(this.envCfg, next);
      invalid(merged);
      await file.write(next);
      this.stored = next;
      this.merged = merged;
      for (const w of merged.tokenWarnings) this.log(`settings: ${w}`);
      this.tokens.reconfigure(merged.cfg.apiTokens);
      this.audit.record(user, action, detail, []);
    });
  }

  // Stores a companion change and hands the result to the monitor; the rest
  // of the app is left alone.
  private changeCompanions(change: (next: StoredCompanions) => void, user: string, action: string, detail: string): Promise<void> {
    return this.queue(async () => {
      const file = this.requireFile();
      const next = structuredClone(this.stored ?? emptySettings());
      const companions: StoredCompanions = { endpoints: [], ...next.companions };
      change(companions);
      next.companions = companions;
      const merged = mergeSettings(this.envCfg, next);
      invalid(merged);
      await file.write(next);
      this.stored = next;
      this.merged = merged;
      for (const w of merged.companionWarnings) this.log(`settings: ${w}`);
      this.companions.reconfigure(merged.cfg.companions);
      this.audit.record(user, action, detail, []);
    });
  }

  // Stores a change to the instances or backup settings and rebuilds fleet,
  // sync and backups. Only while nothing runs on the fleet: a sync or rolling
  // change in progress would otherwise keep writing through the old fleet.
  // The swap holds the old fleet's lock, so nothing starts on it meanwhile,
  // and work still waiting for that lock is refused afterwards. Destinations
  // that sync jobs need are checked here, against the settings as they are
  // when the change runs, so two changes can't each take away one.
  private changeFleet(
    // `jobs`: as they are when the change runs; none can change meanwhile.
    change: (next: StoredSettings, jobs: SyncJobView[]) => void,
    user: string,
    action: string,
    detail: string
  ): Promise<void> {
    return this.queue(async () => {
      const file = this.requireFile();
      const old = this.built;
      const running = () => Boolean(old && (old.sync.busy || old.backups.busy));
      const refuse = () => new AdminError(409, 'A sync, backup or rolling change is running. Try again when it has finished.');
      if (old && (old.fleet.busy || running())) throw refuse();
      const service = await old?.sync.ready;
      const swap = async () => {
        const jobs = service?.overview().jobs ?? [];
        const next = structuredClone(this.stored ?? emptySettings());
        change(next, jobs);
        const merged = mergeSettings(this.envCfg, next);
        invalid(merged);
        refuseNeededDestinations(this.merged.cfg.backups.destinations, merged.cfg.backups.destinations, jobs);
        // Backups don't take the fleet lock: the check and the suspend happen
        // in one step, so none can start on the old service from here on.
        if (running()) throw refuse();
        old?.backups.suspend();
        try {
          await file.write(next);
        } catch (err) {
          old?.backups.resume();
          throw err;
        }
        this.stored = next;
        this.merged = merged;
        for (const w of merged.warnings) this.log(`settings: ${w}`);
        if (old) {
          old.sync.stop();
          old.backups.stop();
          old.fleet.retire();
        }
        this.build();
      };
      // Jobs hold still too: one saved meanwhile was checked against the old
      // instances and sites.
      if (old && service) await old.fleet.exclusive(() => service.hold(swap));
      else await swap();
      this.audit.record(user, action, detail, []);
      if (old) void old.fleet.logoutAll();
    });
  }
}

// Refuses to take away destinations that sync jobs back up to before they
// run: those they name, and, when none would be left, all of them for jobs
// that must back up first (their runs would stop for want of one).
function refuseNeededDestinations(before: DestinationConfig[], after: DestinationConfig[], jobs: SyncJobView[]): void {
  const left = new Set(after.map((d) => d.id));
  const removed = before.map((d) => d.id).filter((id) => !left.has(id));
  if (removed.length === 0) return;
  const users = jobs
    .filter(
      (j) =>
        j.backup.destinations.some((id) => removed.includes(id)) ||
        (left.size === 0 && j.backup.beforeRun === 'always' && j.backup.destinations.length === 0)
    )
    .map((j) => j.name || j.id);
  if (users.length) {
    const ids = removed.map((id) => `"${id}"`).join(', ');
    throw new AdminError(409, `Sync jobs back up to ${ids} before they run: ${users.join(', ')}. Change them first.`);
  }
}

// Refuses settings the app could not start with (the same checks as at startup).
function invalid(merged: Merged): void {
  const problems = validateConfig(merged.cfg, { managed: true });
  if (problems.length) throw new AdminError(400, problems.join(' '));
}

type StoredDestination = StoredBackups['destinations'][number];

// The editable fields of a stored destination; credentials only as "set".
function destinationFields(d: DestinationConfig): BackupDestinationFields {
  if (d.type === 'local') return { type: 'local', path: d.path };
  if (d.type === 's3') {
    return {
      type: 's3',
      endpoint: d.endpoint ? withoutCredentials(d.endpoint) : null,
      region: d.region,
      bucket: d.bucket,
      prefix: d.prefix,
      forcePathStyle: d.forcePathStyle,
      insecureTls: Boolean(d.insecureTls),
      accessKeyIdSet: Boolean(d.accessKeyId),
      secretAccessKeySet: Boolean(d.secretAccessKey),
    };
  }
  return { type: 'webdav', url: d.url, username: d.username ?? null, passwordSet: Boolean(d.password), insecureTls: Boolean(d.insecureTls) };
}

function destinationSecrets(d: StoredDestination): string[] {
  if (d.type === 's3') return [d.secretAccessKey, d.accessKeyId];
  // WebDAV sends them as Basic credentials, which an error page may echo.
  if (d.type === 'webdav' && d.password) {
    return [d.password, Buffer.from(`${d.username ?? ''}:${d.password}`).toString('base64')];
  }
  return [];
}

// A URL without user name and password (for display).
function withoutCredentials(url: string): string {
  try {
    const u = new URL(url);
    if (!u.username && !u.password) return url;
    u.username = '';
    u.password = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return url;
  }
}

// The same S3 endpoint origin, or both on AWS (no endpoint).
function sameStore(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return !a && !b;
  return sameOrigin(a, b);
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

// The target to store for this input. A left-out header value or password is
// the one of `prev`, while that reads the same server (origin) with the same
// header or user name.
function targetConfig(input: CompanionTargetInput, prev: StoredCompanionTarget | undefined): StoredCompanionTarget {
  const url = input.url.trim();
  const same = prev !== undefined && sameOrigin(prev.url, url) ? prev.auth : undefined;
  const a = input.auth;
  let auth: StoredCompanionTarget['auth'];
  if (a.type === 'header') {
    const header = a.header.trim();
    const kept = same?.type === 'header' && same.header.toLowerCase() === header.toLowerCase() ? same.value : undefined;
    const value = a.value || kept;
    if (!value) throw new AdminError(400, `Enter the value for the ${header} header`);
    auth = { type: 'header', header, value };
  } else if (a.type === 'basic') {
    const username = a.username.trim();
    const kept = same?.type === 'basic' && same.username === username ? same.password : undefined;
    const password = a.password || kept;
    auth = { type: 'basic', username, ...(password === undefined ? {} : { password }) };
  }
  return { url, ...(auth ? { auth } : {}), insecureTls: input.insecureTls };
}

// The editable fields of a stored target; credentials only as "set".
function targetFields(t: StoredCompanionTarget): CompanionTargetFields {
  const a = t.auth;
  const auth: CompanionAuthFields = !a
    ? { type: 'none' }
    : a.type === 'header'
      ? { type: 'header', header: a.header, valueSet: Boolean(a.value) }
      : { type: 'basic', username: a.username, passwordSet: Boolean(a.password) };
  return { url: t.url, auth, insecureTls: t.insecureTls };
}

