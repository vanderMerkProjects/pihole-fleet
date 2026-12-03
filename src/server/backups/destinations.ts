// Where backups are stored. Every destination stores objects under canonical
// backup names (see naming.ts) and can list, read and delete them.
//  - local:  a directory (mount an SMB/NFS share or USB disk into the container)
//  - s3:     AWS S3 or any S3-compatible store (MinIO, Backblaze B2, Wasabi,
//            Cloudflare R2, Garage, rclone, …)
//  - webdav: Nextcloud, ownCloud, most NAS boxes, rclone, …

import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AwsV4Signer } from 'aws4fetch';
import { XMLParser } from 'fast-xml-parser';
import { Agent, type Dispatcher, fetch as undiciFetch } from 'undici';
import { parseName } from './naming.js';
import { replaceFile } from '../fsutil.js';

export interface StoredBackup {
  name: string;
  size: number;
}

export interface Listing {
  items: StoredBackup[];
  // false when the listing could not be read completely; retention then
  // deletes nothing.
  complete: boolean;
}

export interface Destination {
  readonly id: string;
  readonly type: 'local' | 's3' | 'webdav';
  // Human-readable target without credentials.
  describe(): string;
  put(name: string, data: Buffer): Promise<void>;
  get(name: string): Promise<Buffer>;
  // All backups, or only those of one instance folder.
  list(instanceSlug?: string): Promise<Listing>;
  remove(name: string): Promise<void>;
  // Writes, reads back, lists and deletes a marker object (never a valid
  // backup name), to check the settings before they are saved: a destination
  // that can't be read back can't be restored from. Throws on failure.
  probe(): Promise<void>;
}

// Not a canonical backup name, so listings and retention never see it. A
// name of its own per probe, so a probe never touches anything else there
// and two probes of one destination never remove each other's marker.
export const PROBE_PREFIX = '.pihole-fleet-write-test-';
const PROBE_DATA = Buffer.from('pihole-fleet write test');

function probeName(): string {
  return `${PROBE_PREFIX}${randomBytes(6).toString('hex')}`;
}

function checkReadBack(data: Buffer, id: string): void {
  if (!data.equals(PROBE_DATA)) throw new Error(`Reading the test file back from ${id} gave different data`);
}

const xml = new XMLParser({ removeNSPrefix: true, parseTagValue: false, isArray: (n) => n === 'Contents' || n === 'response' });

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

function dispatcherFor(insecureTls: boolean | undefined): Dispatcher | undefined {
  return insecureTls ? new Agent({ connect: { rejectUnauthorized: false } }) : undefined;
}

async function send(
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: Buffer },
  dispatcher: Dispatcher | undefined,
  timeoutMs = 120_000
) {
  const res = await undiciFetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(timeoutMs),
    ...(dispatcher ? { dispatcher } : {}),
  });
  return res;
}

// `secrets` are taken out of the response before it is shortened: a
// credential the server echoes and the cut splits would not be found later.
async function failIfNotOk(res: Awaited<ReturnType<typeof send>>, what: string, secrets: readonly string[] = []): Promise<void> {
  if (res.ok) return;
  let text = await res.text().catch(() => '');
  for (const secret of secrets) if (secret) text = text.split(secret).join('…');
  text = text.slice(0, 300);
  throw new Error(`${what} failed: HTTP ${res.status}${text ? ` — ${text}` : ''}`);
}

// ── Local directory ──────────────────────────────────────────────────────────

export class LocalDestination implements Destination {
  readonly type = 'local' as const;

  constructor(
    readonly id: string,
    private readonly dir: string
  ) {}

  describe(): string {
    return this.dir;
  }

  private path(name: string): string {
    if (!parseName(name)) throw new Error('Invalid backup name');
    return join(this.dir, ...name.split('/'));
  }

  async put(name: string, data: Buffer): Promise<void> {
    const target = this.path(name);
    const folder = join(this.dir, name.split('/').at(0) ?? '');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured backup dir + validated name
    await mkdir(folder, { recursive: true, mode: 0o700 });
    // A temp name of its own per write, so concurrent writes never share one.
    const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      // Archives contain password hashes: owner-only.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured backup dir + validated name
      await writeFile(tmp, data, { mode: 0o600 });
      await replaceFile(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured backup dir + validated name
    await chmod(target, 0o600).catch(() => undefined);
  }

  async get(name: string): Promise<Buffer> {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured backup dir + validated name
    return readFile(this.path(name));
  }

  async list(instanceSlug?: string): Promise<Listing> {
    const items: StoredBackup[] = [];
    let folders: string[];
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured backup dir
      folders = instanceSlug ? [instanceSlug] : await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { items, complete: true };
      throw err;
    }
    for (const folder of folders) {
      let files: string[];
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured backup dir
        files = await readdir(join(this.dir, folder));
      } catch {
        continue; // not a folder
      }
      for (const file of files) {
        const name = `${folder}/${file}`;
        if (!parseName(name)) continue;
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured backup dir + validated name
        const st = await stat(join(this.dir, folder, file));
        items.push({ name, size: st.size });
      }
    }
    return { items, complete: true };
  }

  async remove(name: string): Promise<void> {
    await rm(this.path(name), { force: true });
  }

  // The folder must exist already: one created here by a typo would live in
  // the container's own file system and be lost with the next image update.
  async probe(): Promise<void> {
    const marker = join(this.dir, probeName());
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured backup dir
    const isDir = await stat(this.dir).then((st) => st.isDirectory(), () => false);
    if (!isDir) throw new Error(`${this.dir} is not a folder in the container. Mount your share or disk there first.`);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured backup dir + generated name
    await writeFile(marker, PROBE_DATA, { mode: 0o600, flag: 'wx' });
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured backup dir + generated name
      checkReadBack(await readFile(marker), this.id);
      await this.list();
    } finally {
      await rm(marker, { force: true });
    }
  }
}

// ── S3 and compatible ────────────────────────────────────────────────────────

export interface S3Options {
  endpoint?: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  insecureTls?: boolean;
}

export class S3Destination implements Destination {
  readonly type = 's3' as const;
  private readonly dispatcher?: Dispatcher;
  private readonly base: string; // URL of the bucket, ending in '/'
  private readonly prefix: string;
  private readonly secrets: string[];

  constructor(
    readonly id: string,
    private readonly o: S3Options
  ) {
    this.dispatcher = dispatcherFor(o.insecureTls);
    this.secrets = [o.secretAccessKey, o.accessKeyId];
    const endpoint = (o.endpoint ?? `https://s3.${o.region}.amazonaws.com`).replace(/\/+$/, '');
    if (o.forcePathStyle) {
      this.base = `${endpoint}/${encodeURIComponent(o.bucket)}/`;
    } else {
      const u = new URL(endpoint);
      this.base = `${u.protocol}//${o.bucket}.${u.host}${u.pathname.replace(/\/+$/, '')}/`;
    }
    this.prefix = o.prefix ? `${o.prefix.replace(/^\/+|\/+$/g, '')}/` : '';
  }

  describe(): string {
    return `s3://${this.o.bucket}/${this.prefix}${this.o.endpoint ? ` (${new URL(this.o.endpoint).host})` : ''}`;
  }

  private objectUrl(key: string): string {
    return this.base + key.split('/').map(encodeURIComponent).join('/');
  }

  private async request(method: string, url: string, body?: Buffer) {
    // The signer wants a BodyInit; hash the exact bytes we send.
    const payload = body ? (body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer) : undefined;
    const signer = new AwsV4Signer({
      url,
      method,
      body: payload,
      accessKeyId: this.o.accessKeyId,
      secretAccessKey: this.o.secretAccessKey,
      region: this.o.region,
      service: 's3',
    });
    const signed = await signer.sign();
    return send(url, { method, headers: Object.fromEntries(signed.headers), body }, this.dispatcher);
  }

  async put(name: string, data: Buffer): Promise<void> {
    if (!parseName(name)) throw new Error('Invalid backup name');
    await failIfNotOk(await this.request('PUT', this.objectUrl(this.prefix + name), data), `Upload to ${this.id}`, this.secrets);
  }

  async get(name: string): Promise<Buffer> {
    if (!parseName(name)) throw new Error('Invalid backup name');
    const res = await this.request('GET', this.objectUrl(this.prefix + name));
    await failIfNotOk(res, `Download from ${this.id}`, this.secrets);
    return Buffer.from(await res.arrayBuffer());
  }

  async list(instanceSlug?: string): Promise<Listing> {
    const items: StoredBackup[] = [];
    let token: string | undefined;
    const prefix = instanceSlug ? `${this.prefix}${instanceSlug}/` : this.prefix;
    for (let page = 0; page < 1000; page++) {
      const params = new URLSearchParams({ 'list-type': '2', prefix });
      if (token) params.set('continuation-token', token);
      const res = await this.request('GET', `${this.base}?${params.toString()}`);
      await failIfNotOk(res, `Listing ${this.id}`, this.secrets);
      const doc = xml.parse(await res.text()) as {
        ListBucketResult?: { Contents?: { Key?: string; Size?: string }[]; IsTruncated?: string; NextContinuationToken?: string };
      };
      const r = doc.ListBucketResult;
      for (const c of asArray(r?.Contents)) {
        const name = (c.Key ?? '').slice(this.prefix.length);
        if (parseName(name)) items.push({ name, size: Number(c.Size ?? 0) });
      }
      if (r?.IsTruncated !== 'true') return { items, complete: true };
      token = r.NextContinuationToken;
      if (!token) break;
    }
    return { items, complete: false };
  }

  async remove(name: string): Promise<void> {
    if (!parseName(name)) throw new Error('Invalid backup name');
    const res = await this.request('DELETE', this.objectUrl(this.prefix + name));
    if (res.status !== 404) await failIfNotOk(res, `Delete on ${this.id}`, this.secrets);
  }

  async probe(): Promise<void> {
    const url = this.objectUrl(this.prefix + probeName());
    await failIfNotOk(await this.request('PUT', url, PROBE_DATA), `Upload to ${this.id}`, this.secrets);
    try {
      const res = await this.request('GET', url);
      await failIfNotOk(res, `Download from ${this.id}`, this.secrets);
      checkReadBack(Buffer.from(await res.arrayBuffer()), this.id);
      await this.list();
    } finally {
      const res = await this.request('DELETE', url);
      if (res.status !== 404) await failIfNotOk(res, `Delete on ${this.id}`, this.secrets);
    }
  }
}

// ── WebDAV ───────────────────────────────────────────────────────────────────

export interface WebDavOptions {
  url: string;
  username?: string;
  password?: string;
  insecureTls?: boolean;
}

export class WebDavDestination implements Destination {
  readonly type = 'webdav' as const;
  private readonly dispatcher?: Dispatcher;
  private readonly base: string; // folder URL ending in '/'
  private readonly basePath: string;
  // Sent as Basic credentials, which an error page may echo.
  private readonly secrets: string[];

  constructor(
    readonly id: string,
    private readonly o: WebDavOptions
  ) {
    this.dispatcher = dispatcherFor(o.insecureTls);
    this.base = o.url.endsWith('/') ? o.url : `${o.url}/`;
    this.secrets = o.password ? [o.password, Buffer.from(`${o.username ?? ''}:${o.password}`).toString('base64')] : [];
    this.basePath = decodeURIComponent(new URL(this.base).pathname);
  }

  describe(): string {
    const u = new URL(this.base);
    return `${u.host}${u.pathname}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { ...extra };
    if (this.o.username !== undefined) {
      h.Authorization = `Basic ${Buffer.from(`${this.o.username}:${this.o.password ?? ''}`).toString('base64')}`;
    }
    return h;
  }

  private url(rel: string): string {
    return this.base + rel.split('/').map(encodeURIComponent).join('/');
  }

  // Creates a collection; "already exists" answers are fine.
  private async mkcol(url: string): Promise<void> {
    const res = await send(url, { method: 'MKCOL', headers: this.headers() }, this.dispatcher);
    if (res.ok || res.status === 405 || res.status === 301) return;
    await failIfNotOk(res, `Creating folder on ${this.id}`, this.secrets);
  }

  async put(name: string, data: Buffer): Promise<void> {
    if (!parseName(name)) throw new Error('Invalid backup name');
    await this.mkcol(this.base);
    await this.mkcol(this.url(`${name.split('/').at(0) ?? ''}/`));
    const res = await send(this.url(name), { method: 'PUT', headers: this.headers({ 'Content-Type': 'application/octet-stream' }), body: data }, this.dispatcher);
    await failIfNotOk(res, `Upload to ${this.id}`, this.secrets);
  }

  async get(name: string): Promise<Buffer> {
    if (!parseName(name)) throw new Error('Invalid backup name');
    const res = await send(this.url(name), { method: 'GET', headers: this.headers() }, this.dispatcher);
    await failIfNotOk(res, `Download from ${this.id}`, this.secrets);
    return Buffer.from(await res.arrayBuffer());
  }

  private async propfind(url: string): Promise<{ href: string; size: number; collection: boolean }[] | null> {
    const res = await send(url, { method: 'PROPFIND', headers: this.headers({ Depth: '1', 'Content-Type': 'application/xml' }) }, this.dispatcher);
    if (res.status === 404) return null;
    await failIfNotOk(res, `Listing ${this.id}`, this.secrets);
    type Prop = { getcontentlength?: string; resourcetype?: { collection?: unknown } | string };
    const doc = xml.parse(await res.text()) as {
      multistatus?: { response?: { href?: string; propstat?: { prop?: Prop } | { prop?: Prop }[] }[] };
    };
    return asArray(doc.multistatus?.response).map((r) => {
      const prop = asArray(r.propstat).map((p) => p.prop).find(Boolean) ?? {};
      const rt = prop.resourcetype;
      return {
        href: decodeURIComponent(new URL(r.href ?? '', this.base).pathname),
        size: Number(prop.getcontentlength ?? 0),
        collection: typeof rt === 'object' && 'collection' in rt,
      };
    });
  }

  async list(instanceSlug?: string): Promise<Listing> {
    const items: StoredBackup[] = [];
    let rels: string[];
    if (instanceSlug) {
      rels = [instanceSlug];
    } else {
      const top = await this.propfind(this.base);
      if (!top) return { items, complete: true };
      rels = top
        .filter((e) => e.collection && e.href !== this.basePath)
        .map((e) => e.href.slice(this.basePath.length).replace(/\/+$/, ''));
    }
    let complete = true;
    for (const rel of rels) {
      try {
        for (const f of (await this.propfind(this.url(`${rel}/`))) ?? []) {
          const name = f.href.slice(this.basePath.length);
          if (!f.collection && parseName(name)) items.push({ name, size: f.size });
        }
      } catch {
        complete = false;
      }
    }
    return { items, complete };
  }

  async remove(name: string): Promise<void> {
    if (!parseName(name)) throw new Error('Invalid backup name');
    const res = await send(this.url(name), { method: 'DELETE', headers: this.headers() }, this.dispatcher);
    if (res.status !== 404) await failIfNotOk(res, `Delete on ${this.id}`, this.secrets);
  }

  async probe(): Promise<void> {
    await this.mkcol(this.base);
    const url = this.url(probeName());
    const put = await send(url, { method: 'PUT', headers: this.headers({ 'Content-Type': 'application/octet-stream' }), body: PROBE_DATA }, this.dispatcher);
    await failIfNotOk(put, `Upload to ${this.id}`, this.secrets);
    try {
      const res = await send(url, { method: 'GET', headers: this.headers() }, this.dispatcher);
      await failIfNotOk(res, `Download from ${this.id}`, this.secrets);
      checkReadBack(Buffer.from(await res.arrayBuffer()), this.id);
      // Folders that can't be listed would hide their backups from the app.
      if (!(await this.list()).complete) throw new Error(`Listing ${this.id} failed for one of its folders`);
    } finally {
      const res = await send(url, { method: 'DELETE', headers: this.headers() }, this.dispatcher);
      if (res.status !== 404) await failIfNotOk(res, `Delete on ${this.id}`, this.secrets);
    }
  }
}
