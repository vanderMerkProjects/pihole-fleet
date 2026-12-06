// Pi-hole v6 REST API client for one instance.
//   https://docs.pi-hole.net/api/  (live reference at <pihole>/api/docs)
//
// Session auth: POST /api/auth with the (app) password returns a session id
// sent as `X-FTL-SID`. Unlike a one-shot script we keep one session per
// instance and re-authenticate on 401, so the UI doesn't burn through
// Pi-hole's small concurrent-session pool (webserver.api.max_sessions).
// An empty password means the instance has no password set.

import { Agent, type Dispatcher, FormData, fetch as undiciFetch } from 'undici';
import type { InstanceConfig } from '../config.js';
import type {
  PiClient,
  PiDomain,
  PiGroup,
  PiList,
  PiMessage,
  PiLog,
  LogFile,
  PiNetworkDevice,
  PiNetworkInfo,
  PiSearch,
  PiSearchDomain,
  PiSearchGravity,
  DomainKind,
  DomainType,
  ListType,
} from '../../shared/types.js';
import { parseNetworkDevices, parseNetworkInfo } from './network.js';

import type { DhcpLease, InstanceSystem } from '../../shared/system.js';
import {
  BadResponseError,
  parseDhcpActive,
  parseFtl,
  parseHost,
  parseLeases,
  parseMetrics,
  parseSensors,
  parseSystem,
  parseVersions,
} from './system.js';

const NETWORK_MAX_DEVICES = 999;
const NETWORK_MAX_ADDRESSES = 25;

export class PiholeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly key?: string,
    readonly hint?: string | null
  ) {
    super(message);
    this.name = 'PiholeApiError';
  }
}

interface RequestOptions {
  // multipart body (sent instead of `body`)
  form?: FormData;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  // Return the raw Response instead of parsing JSON (streams, binary).
  raw?: boolean;
  timeoutMs?: number;
}

interface Processed {
  processed?: {
    success?: { item: string }[];
    errors?: { item: string; error: string }[];
    failed?: { item: string; error: string }[];
  } | null;
}

const ALREADY_PRESENT = /already present/i;

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

class Semaphore {
  private queue: (() => void)[] = [];
  private active = 0;
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

export class PiholeClient {
  readonly name: string;
  readonly url: string;
  readonly dnsAddress?: string;
  private readonly password: string;
  private readonly dispatcher?: Dispatcher;
  private readonly timeoutMs: number;
  private sid: string | null = null;
  private loginInFlight: Promise<string | null> | null = null;
  private readonly limiter: Semaphore;

  constructor(cfg: InstanceConfig, opts: { timeoutMs?: number; concurrency?: number } = {}) {
    this.limiter = new Semaphore(opts.concurrency ?? 4);
    this.name = cfg.name;
    this.url = cfg.url;
    this.dnsAddress = cfg.dnsAddress;
    this.password = cfg.password;
    this.timeoutMs = opts.timeoutMs ?? 15000;
    if (cfg.insecureTls) {
      this.dispatcher = new Agent({ connect: { rejectUnauthorized: false } });
    }
  }

  // ── Transport ─────────────────────────────────────────────────────────────

  // The timeout covers the whole exchange, including reading the body: the
  // caller must call `done()` once it has consumed the response. For raw
  // (streamed) responses the timer keeps running and bounds the stream too.
  private async fetch(
    path: string,
    init: { method: string; headers?: Record<string, string>; body?: string | FormData; timeoutMs?: number }
  ): Promise<{ res: Response; done: () => void; signal: AbortSignal }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => { ctrl.abort(); }, init.timeoutMs ?? this.timeoutMs);
    timer.unref();
    const done = () => { clearTimeout(timer); };
    try {
      // undici's own fetch, so a custom dispatcher (insecureTls) matches the
      // undici version that runs the request.
      const res = (await undiciFetch(`${this.url}/api${path}`, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: ctrl.signal,
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
      })) as unknown as Response;
      return { res, done, signal: ctrl.signal };
    } catch (err) {
      done();
      throw this.transportError(err, ctrl.signal);
    }
  }

  private transportError(err: unknown, signal: AbortSignal): PiholeApiError {
    if (err instanceof PiholeApiError) return err;
    if (signal.aborted) return new PiholeApiError(`Timed out talking to ${this.name}`, 0, 'timeout');
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    return new PiholeApiError(
      `Cannot reach ${this.name}: ${cause?.code ?? cause?.message ?? (err as Error).message}`,
      0,
      'unreachable'
    );
  }

  // Reads the body as text within the request's timeout.
  private async readText(r: { res: Response; done: () => void; signal: AbortSignal }): Promise<string> {
    try {
      return await r.res.text();
    } catch (err) {
      throw this.transportError(err, r.signal);
    } finally {
      r.done();
    }
  }

  private async login(): Promise<string | null> {
    if (!this.password) return null;
    const r = await this.fetch('/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: this.password }),
    });
    const text = await this.readText(r);
    let data: {
      session?: { valid?: boolean; sid?: string | null; message?: string };
      error?: { key?: string; message?: string; hint?: string };
    } = {};
    try {
      data = JSON.parse(text) as typeof data;
    } catch {
      /* not JSON */
    }
    if (!r.res.ok || !data.session?.valid || !data.session.sid) {
      const msg = data.error?.message ?? data.session?.message ?? `HTTP ${r.res.status}`;
      throw new PiholeApiError(`Login to ${this.name} failed: ${msg}`, r.res.status || 401, 'auth');
    }
    return data.session.sid;
  }

  // Returns the current session id, logging in if needed. Pass the sid a
  // request was rejected with to replace it — but only if it is still the
  // current one, so concurrent 401s share a single re-login.
  private async session(rejected?: string | null): Promise<string | null> {
    if (!this.password) return null;
    if (this.sid && this.sid !== rejected) return this.sid;
    if (!this.loginInFlight) {
      this.loginInFlight = this.login()
        .then((sid) => {
          this.sid = sid;
          return sid;
        })
        .finally(() => {
          this.loginInFlight = null;
        });
    }
    return this.loginInFlight;
  }

  async logout(): Promise<void> {
    const sid = this.sid;
    this.sid = null;
    if (!sid) return;
    try {
      const r = await this.fetch('/auth', { method: 'DELETE', headers: { 'X-FTL-SID': sid } });
      await this.readText(r).catch(() => '');
    } catch {
      /* best effort */
    }
  }

  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    return this.limiter.run(async () => {
      let qs = '';
      if (opts.query) {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(opts.query)) {
          if (v !== undefined) params.set(k, String(v));
        }
        const s = params.toString();
        if (s) qs = `?${s}`;
      }
      const send = async (sid: string | null) =>
        this.fetch(`${path}${qs}`, {
          method,
          timeoutMs: opts.timeoutMs,
          headers: {
            ...(opts.body !== undefined && !opts.form ? { 'Content-Type': 'application/json' } : {}),
            ...(sid ? { 'X-FTL-SID': sid } : {}),
          },
          body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
        });

      const sid = await this.session();
      let r = await send(sid);
      if (r.res.status === 401 && this.password) {
        await this.readText(r).catch(() => '');
        r = await send(await this.session(sid));
      }
      if (!r.res.ok) {
        const text = await this.readText(r);
        let key: string | undefined;
        let message = text || `HTTP ${r.res.status}`;
        let hint: string | null | undefined;
        try {
          const j = JSON.parse(text) as { error?: { key?: string; message?: string; hint?: string | null } };
          if (j.error) {
            key = j.error.key;
            message = j.error.message ?? message;
            hint = j.error.hint;
          }
        } catch {
          /* not JSON */
        }
        throw new PiholeApiError(message, r.res.status, key, hint);
      }
      if (opts.raw) return r.res as unknown as T;
      const text = await this.readText(r);
      if (r.res.status === 204 || !text) return undefined as T;
      return JSON.parse(text) as T;
    });
  }

  get<T>(path: string, query?: RequestOptions['query']) {
    return this.request<T>('GET', path, { query });
  }

  // Throws if processed.errors contains anything other than "already present".
  private checkProcessed(res: Processed | undefined): void {
    const errs = [...(res?.processed?.errors ?? []), ...(res?.processed?.failed ?? [])].filter(
      (e) => !ALREADY_PRESENT.test(e.error)
    );
    if (errs.length) {
      throw new PiholeApiError(errs.map((e) => `${e.item}: ${e.error}`).join('; '), 400, 'processed');
    }
  }

  private static isAlreadyPresent(err: unknown): boolean {
    return (
      err instanceof PiholeApiError &&
      (ALREADY_PRESENT.test(err.message) || ALREADY_PRESENT.test(err.hint ?? ''))
    );
  }

  // POST to create; if it already exists, PUT to make it match. Returns whether
  // it was created (true) or updated (false).
  private async upsert(
    create: () => Promise<Processed | undefined>,
    update: () => Promise<unknown>
  ): Promise<'created' | 'updated'> {
    try {
      const res = await create();
      const present = [...(res?.processed?.errors ?? []), ...(res?.processed?.failed ?? [])].some((e) =>
        ALREADY_PRESENT.test(e.error)
      );
      this.checkProcessed(res);
      if (!present) return 'created';
    } catch (err) {
      if (!PiholeClient.isAlreadyPresent(err)) throw err;
    }
    await update();
    return 'updated';
  }

  // A list response without its array is an error, never "no entries": sync
  // would otherwise read a broken response as "everything was deleted".
  private listOf<T>(v: T[] | undefined, what: string): T[] {
    if (!Array.isArray(v)) throw new PiholeApiError(`Unexpected response from ${this.name}: no ${what} list`, 502, 'bad_response');
    return v;
  }

  // ── Domains ───────────────────────────────────────────────────────────────

  async getDomains(): Promise<PiDomain[]> {
    const r = await this.get<{ domains?: PiDomain[] }>('/domains');
    return this.listOf(r.domains, 'domains');
  }

  upsertDomain(d: {
    domain: string;
    type: DomainType;
    kind: DomainKind;
    comment: string | null;
    groups: number[];
    enabled: boolean;
  }) {
    const body = { comment: d.comment, groups: d.groups, enabled: d.enabled };
    return this.upsert(
      () => this.request<Processed>('POST', `/domains/${d.type}/${d.kind}`, { body: { domain: d.domain, ...body } }),
      () =>
        this.request('PUT', `/domains/${d.type}/${d.kind}/${encodeURIComponent(d.domain)}`, {
          body: { type: d.type, kind: d.kind, ...body },
        })
    );
  }

  async deleteDomains(items: { domain: string; type: DomainType; kind: DomainKind }[]): Promise<void> {
    if (!items.length) return;
    await this.request('POST', '/domains:batchDelete', {
      body: items.map((i) => ({ item: i.domain, type: i.type, kind: i.kind })),
    });
  }

  // ── Adlists ───────────────────────────────────────────────────────────────

  async getLists(): Promise<PiList[]> {
    const r = await this.get<{ lists?: PiList[] }>('/lists');
    return this.listOf(r.lists, 'lists');
  }

  upsertList(l: { address: string; type: ListType; comment: string | null; groups: number[]; enabled: boolean }) {
    const body = { comment: l.comment, groups: l.groups, enabled: l.enabled };
    return this.upsert(
      () => this.request<Processed>('POST', '/lists', { query: { type: l.type }, body: { address: l.address, type: l.type, ...body } }),
      () =>
        this.request('PUT', `/lists/${encodeURIComponent(l.address)}`, {
          query: { type: l.type },
          body: { type: l.type, ...body },
        })
    );
  }

  async deleteLists(items: { address: string; type: ListType }[]): Promise<void> {
    if (!items.length) return;
    await this.request('POST', '/lists:batchDelete', {
      body: items.map((i) => ({ item: i.address, type: i.type })),
    });
  }

  // ── Groups ────────────────────────────────────────────────────────────────

  async getGroups(): Promise<PiGroup[]> {
    const r = await this.get<{ groups?: PiGroup[] }>('/groups');
    return this.listOf(r.groups, 'groups');
  }

  upsertGroup(g: { name: string; comment: string | null; enabled: boolean }) {
    return this.upsert(
      () => this.request<Processed>('POST', '/groups', { body: g }),
      () => this.request('PUT', `/groups/${encodeURIComponent(g.name)}`, { body: g })
    );
  }

  async deleteGroups(names: string[]): Promise<void> {
    if (!names.length) return;
    await this.request('POST', '/groups:batchDelete', { body: names.map((item) => ({ item })) });
  }

  // ── Clients ───────────────────────────────────────────────────────────────

  async getClients(): Promise<PiClient[]> {
    const r = await this.get<{ clients?: PiClient[] }>('/clients');
    return this.listOf(r.clients, 'clients');
  }

  upsertClient(c: { client: string; comment: string | null; groups: number[] }) {
    const body = { comment: c.comment, groups: c.groups };
    return this.upsert(
      () => this.request<Processed>('POST', '/clients', { body: { client: c.client, ...body } }),
      () => this.request('PUT', `/clients/${encodeURIComponent(c.client)}`, { body })
    );
  }

  async deleteClients(clients: string[]): Promise<void> {
    if (!clients.length) return;
    await this.request('POST', '/clients:batchDelete', { body: clients.map((item) => ({ item })) });
  }

  // ── Config ────────────────────────────────────────────────────────────────

  getConfigDetailed() {
    // `dns_servers`: Pi-hole's suggested upstream providers.
    return this.get<{ config: Record<string, unknown>; dns_servers?: unknown }>('/config', { detailed: true });
  }

  getConfigElement<T = unknown>(path: string) {
    return this.get<{ config: T }>(`/config/${path.split('.').join('/')}`);
  }

  patchConfig(config: Record<string, unknown>, restart = true) {
    return this.request('PATCH', '/config', { query: restart ? undefined : { restart: false }, body: { config } });
  }

  async addConfigArrayItem(path: string, value: string): Promise<void> {
    try {
      await this.request('PUT', `/config/${path.split('.').join('/')}/${encodeURIComponent(value)}`);
    } catch (err) {
      if (!PiholeClient.isAlreadyPresent(err)) throw err;
    }
  }

  async deleteConfigArrayItem(path: string, value: string): Promise<void> {
    try {
      await this.request('DELETE', `/config/${path.split('.').join('/')}/${encodeURIComponent(value)}`);
    } catch (err) {
      if (err instanceof PiholeApiError && err.status === 404) return;
      throw err;
    }
  }

  // ── Stats / info ──────────────────────────────────────────────────────────

  getSummary() {
    return this.get<Record<string, unknown>>('/stats/summary');
  }
  getDatabaseSummary(from: number, until: number) {
    return this.get<Record<string, unknown>>('/stats/database/summary', { from, until });
  }
  getTopDomains(count: number, blocked: boolean, range?: { from: number; until: number }) {
    return range
      ? this.get<Record<string, unknown>>('/stats/database/top_domains', { count, blocked, ...range })
      : this.get<Record<string, unknown>>('/stats/top_domains', { count, blocked });
  }
  getTopClients(count: number, blocked: boolean, range?: { from: number; until: number }) {
    return range
      ? this.get<Record<string, unknown>>('/stats/database/top_clients', { count, blocked, ...range })
      : this.get<Record<string, unknown>>('/stats/top_clients', { count, blocked });
  }
  getUpstreams(range?: { from: number; until: number }) {
    return range
      ? this.get<Record<string, unknown>>('/stats/database/upstreams', range)
      : this.get<Record<string, unknown>>('/stats/upstreams');
  }
  getHistory(range?: { from: number; until: number }) {
    return range
      ? this.get<Record<string, unknown>>('/history/database', range)
      : this.get<Record<string, unknown>>('/history');
  }
  // Live: N=0 returns every client, so the fleet-wide ranking is not cut short
  // by each instance's own top N.
  getClientHistory(range?: { from: number; until: number }) {
    return range
      ? this.get<Record<string, unknown>>('/history/database/clients', range)
      : this.get<Record<string, unknown>>('/history/clients', { N: 0 });
  }
  getQueryTypes(range?: { from: number; until: number }) {
    return range
      ? this.get<Record<string, unknown>>('/stats/database/query_types', range)
      : this.get<Record<string, unknown>>('/stats/query_types');
  }
  // Query log. Filters are passed through as Pi-hole's own parameters; the
  // timeout is short because the page polls this in live mode, except for
  // reads from the long-term database (`disk`), which can be slow.
  getQueries(params: Record<string, string | number | undefined>, disk = false) {
    return this.request<Record<string, unknown>>('GET', '/queries', {
      query: disk ? { ...params, disk: 'true' } : params,
      timeoutMs: disk ? 60_000 : 10_000,
    });
  }
  getQuerySuggestions() {
    return this.request<{ suggestions?: Record<string, unknown> }>('GET', '/queries/suggestions', { timeoutMs: 10_000 });
  }
  getVersion() {
    return this.get<Record<string, unknown>>('/info/version');
  }
  getMessagesCount() {
    return this.get<{ count?: number }>('/info/messages/count');
  }
  // Diagnosis messages. Pi-hole numbers them from 1; a message without such
  // an id could not be dismissed, so it fails the whole answer like a missing
  // list does.
  async getMessages(): Promise<PiMessage[]> {
    const r = await this.get<{ messages?: unknown[] }>('/info/messages');
    return this.listOf(r.messages, 'messages').map((m) => {
      const o = (m ?? {}) as Record<string, unknown>;
      if (typeof o.id !== 'number' || !Number.isInteger(o.id) || o.id < 1) {
        throw new PiholeApiError(`Unexpected response from ${this.name}: a message without an id`, 502, 'bad_response');
      }
      return {
        id: o.id,
        timestamp: typeof o.timestamp === 'number' ? o.timestamp : 0,
        type: typeof o.type === 'string' ? o.type : '',
        plain: typeof o.plain === 'string' ? o.plain : '',
        html: typeof o.html === 'string' ? o.html : '',
      };
    });
  }
  // Returns false when there was no such message (already dismissed).
  async deleteMessage(id: number): Promise<boolean> {
    try {
      await this.request('DELETE', `/info/messages/${id}`);
      return true;
    } catch (err) {
      if (err instanceof PiholeApiError && err.status === 404) return false;
      throw err;
    }
  }
  // A log file's lines after `nextID`, or Pi-hole's whole buffer without it.
  // Without its list, a usable nextID or a well-formed line the answer is an
  // error: the cursor must not move past lines that were never shown. Errors
  // never quote the log itself.
  async getLog(file: LogFile, nextID?: number): Promise<PiLog> {
    const r = await this.request<{ log?: unknown[]; nextID?: unknown; pid?: unknown; file?: unknown }>(
      'GET',
      `/logs/${file}`,
      { query: { nextID }, timeoutMs: 10_000 }
    );
    const lines = this.listOf(r.log, 'log').map((l) => {
      const o = (l ?? {}) as Record<string, unknown>;
      if (typeof o.message !== 'string' || typeof o.timestamp !== 'number') {
        throw new PiholeApiError(`Unexpected response from ${this.name}: a log line without its text or time`, 502, 'bad_response');
      }
      return {
        timestamp: o.timestamp,
        message: o.message,
        prio: typeof o.prio === 'string' && o.prio !== '' ? o.prio : null,
      };
    });
    if (!isCount(r.nextID)) {
      throw new PiholeApiError(`Unexpected response from ${this.name}: no nextID for the log`, 502, 'bad_response');
    }
    return {
      lines,
      nextID: r.nextID,
      pid: isCount(r.pid) ? r.pid : null,
      file: typeof r.file === 'string' && r.file !== '' ? r.file : null,
    };
  }
  // ── Network ───────────────────────────────────────────────────────────────

  private badResponse = (what: string): never => {
    throw new PiholeApiError(`Unexpected response from ${this.name}: ${what}`, 502, 'bad_response');
  };

  // The devices Pi-hole has seen (its network table), most recently active
  // first. FTL returns only 10 devices with 3 addresses each unless asked for
  // more; these are the limits Pi-hole's own Network page uses. One more of
  // each is asked for, to tell whether anything was cut off (`more`).
  async getNetworkDevices(maxDevices = NETWORK_MAX_DEVICES): Promise<{ devices: PiNetworkDevice[]; more: boolean }> {
    const r = await this.get<unknown>('/network/devices', {
      max_devices: maxDevices + 1,
      max_addresses: NETWORK_MAX_ADDRESSES + 1,
    });
    const devices = parseNetworkDevices(r, this.badResponse, NETWORK_MAX_ADDRESSES);
    return { devices: devices.slice(0, maxDevices), more: devices.length > maxDevices };
  }
  // Returns false when there was no such device (already deleted).
  async deleteNetworkDevice(id: number): Promise<boolean> {
    try {
      await this.request('DELETE', `/network/devices/${id}`);
      return true;
    } catch (err) {
      if (err instanceof PiholeApiError && err.status === 404) return false;
      throw err;
    }
  }
  // Default gateway and interfaces (addresses, link state, traffic counters).
  async getNetworkInfo(): Promise<PiNetworkInfo> {
    const r = await this.get<unknown>('/network/gateway', { detailed: true });
    return parseNetworkInfo(r, this.badResponse);
  }

  // Pi-hole's Search Lists: the allow/deny entries, regexes and adlists that
  // match a domain. `limit` is Pi-hole's N, applied to each kind of match.
  // A partial search scans the whole gravity table, hence the longer timeout.
  async searchLists(domain: string, opts: { partial: boolean; limit: number }): Promise<PiSearch> {
    const r = await this.request<unknown>('GET', `/search/${encodeURIComponent(domain)}`, {
      query: { partial: opts.partial, N: opts.limit },
      timeoutMs: 60_000,
    });
    return parseSearch(this.name, r);
  }
  getBlocking() {
    return this.get<{ blocking: string; timer: number | null }>('/dns/blocking');
  }
  setBlocking(blocking: boolean, timer: number | null) {
    return this.request<{ blocking: string; timer: number | null }>('POST', '/dns/blocking', {
      body: { blocking, timer },
    });
  }

  // ── Actions ───────────────────────────────────────────────────────────────

  // Streams gravity output; the caller reads the body.
  runGravity(): Promise<Response> {
    return this.request<Response>('POST', '/action/gravity', { raw: true, timeoutMs: 15 * 60_000 });
  }

  restartDns() {
    return this.request('POST', '/action/restartdns');
  }

  // Empties pihole.log (FTL keeps its own log). Like a DNS restart, Pi-hole
  // refuses it unless webserver.api.allow_destructive is on.
  async flushLogs(): Promise<void> {
    await this.request('POST', '/action/flush/logs');
  }

  // Empties the network table (Network page) and its addresses.
  async flushNetwork(): Promise<void> {
    await this.request('POST', '/action/flush/network');
  }

  // ── System information ────────────────────────────────────────────────────

  // Parses an answer; a missing or malformed field fails the request like a
  // bad response from Pi-hole.
  private parsed<T>(raw: unknown, parse: (raw: unknown) => T): T {
    try {
      return parse(raw);
    } catch (err) {
      if (err instanceof BadResponseError) {
        throw new PiholeApiError(`Unexpected response from ${this.name}: ${err.message}`, 502, 'bad_response');
      }
      throw err;
    }
  }

  async getSystemInfo(): Promise<InstanceSystem> {
    const [host, system, sensors, version, ftl, metrics] = await Promise.all([
      this.get('/info/host'),
      this.get('/info/system'),
      this.get('/info/sensors'),
      this.get('/info/version'),
      this.get('/info/ftl'),
      this.get('/info/metrics'),
    ]);
    return {
      host: this.parsed(host, parseHost),
      system: this.parsed(system, parseSystem),
      sensors: this.parsed(sensors, parseSensors),
      versions: this.parsed(version, parseVersions),
      ftl: this.parsed(ftl, parseFtl),
      metrics: this.parsed(metrics, parseMetrics),
    };
  }

  // ── DHCP ──────────────────────────────────────────────────────────────────

  // The active leases, as Pi-hole reads them from its lease file. The file
  // can still hold leases after the DHCP server was turned off.
  async getDhcpLeases(): Promise<DhcpLease[]> {
    return this.parsed(await this.get('/dhcp/leases'), parseLeases);
  }

  async getDhcpActive(): Promise<boolean> {
    return this.parsed(await this.get('/config/dhcp/active'), parseDhcpActive);
  }

  // Returns false when there was no such lease (already gone).
  async deleteDhcpLease(ip: string): Promise<boolean> {
    try {
      await this.request('DELETE', `/dhcp/leases/${encodeURIComponent(ip)}`);
      return true;
    } catch (err) {
      if (err instanceof PiholeApiError && err.status === 404) return false;
      throw err;
    }
  }

  async exportTeleporter(): Promise<ArrayBuffer> {
    const res = await this.getTeleporter();
    return res.arrayBuffer();
  }

  // Restores (parts of) a Teleporter archive. Options select what to import;
  // omitted parts are skipped. Needs webserver.api.app_sudo for app passwords.
  importTeleporter(
    zip: ArrayBuffer,
    options: { config: boolean; dhcp_leases: boolean; gravity: Record<string, boolean> }
  ) {
    const form = new FormData();
    form.append('file', new Blob([zip], { type: 'application/zip' }), 'teleporter.zip');
    form.append('import', JSON.stringify(options));
    return this.request<{ files?: string[] }>('POST', '/teleporter', { form, timeoutMs: 300_000 });
  }

  getTeleporter(): Promise<Response> {
    return this.request<Response>('GET', '/teleporter', { raw: true, timeoutMs: 120_000 });
  }
}

// ── Search Lists ────────────────────────────────────────────────────────────

const badSearch = (name: string, what: string) =>
  new PiholeApiError(`Unexpected response from ${name}: ${what}`, 502, 'bad_response');

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const searchComment = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const searchGroups = (v: unknown): number[] =>
  Array.isArray(v) ? v.filter((g): g is number => typeof g === 'number' && Number.isInteger(g)) : [];

// Reads Pi-hole's answer to GET /api/search/{domain}. A missing list of
// matches is an error, never "no matches", and so is a match without what
// identifies it (a page would otherwise link to the wrong entry).
export function parseSearch(name: string, raw: unknown): PiSearch {
  const search = isRecord(raw) ? raw.search : undefined;
  if (!isRecord(search)) throw badSearch(name, 'no search result');
  const { domains, gravity } = search;
  if (!Array.isArray(domains)) throw badSearch(name, 'no domains list');
  if (!Array.isArray(gravity)) throw badSearch(name, 'no gravity list');

  const parsedDomains = domains.map((d): PiSearchDomain => {
    const o = isRecord(d) ? d : {};
    const { id, domain, type, kind } = o;
    if (
      typeof id !== 'number' ||
      typeof domain !== 'string' ||
      !domain ||
      (type !== 'allow' && type !== 'deny') ||
      (kind !== 'exact' && kind !== 'regex')
    ) {
      throw badSearch(name, 'a domain match without its id, domain, type or kind');
    }
    return {
      id,
      domain,
      type,
      kind,
      comment: searchComment(o.comment),
      enabled: o.enabled !== false,
      groups: searchGroups(o.groups),
    };
  });

  const parsedGravity = gravity.map((g): PiSearchGravity => {
    const o = isRecord(g) ? g : {};
    const { id, domain, address, type } = o;
    if (
      typeof id !== 'number' ||
      typeof domain !== 'string' ||
      typeof address !== 'string' ||
      !address ||
      (type !== 'block' && type !== 'allow')
    ) {
      throw badSearch(name, 'an adlist match without its id, address or type');
    }
    return {
      id,
      domain,
      address,
      type,
      comment: searchComment(o.comment),
      enabled: o.enabled !== false,
      groups: searchGroups(o.groups),
    };
  });

  const returned = parsedDomains.length + parsedGravity.length;
  const results = isRecord(search.results) ? search.results : {};
  const total = typeof results.total === 'number' && results.total >= returned ? results.total : returned;
  return { domains: parsedDomains, gravity: parsedGravity, total, returned };
}
