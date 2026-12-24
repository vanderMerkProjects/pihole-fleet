// Takes Teleporter backups of instances and stores them in every configured
// destination; lists, downloads, restores and prunes them; runs the backup
// schedule.

import { Cron } from 'croner';
import type {
  BackupDestinationView,
  BackupItem,
  BackupResult,
  BackupRun,
  BackupsOverview,
  InstanceResult,
} from '../../shared/types.js';
import type { AuditLog } from '../audit.js';
import { errorResult, type Fleet } from '../fleet/fleet.js';
import { PiholeApiError } from '../pihole/client.js';
import { readGravityOutput } from '../pihole/gravity.js';
import type { BackupsConfig, DestinationConfig } from './config.js';
import { decrypt, encrypt } from './crypto.js';
import { type Destination, LocalDestination, S3Destination, WebDavDestination } from './destinations.js';
import { type BackupReason, buildName, canonicalName, instanceSlug, newBackupId, parseName, reasonClass } from './naming.js';

export interface RestoreParts {
  config: boolean;
  dhcp_leases: boolean;
  gravity: Record<string, boolean>;
}

export function createDestination(d: DestinationConfig): Destination {
  if (d.type === 'local') return new LocalDestination(d.id, d.path);
  if (d.type === 's3') return new S3Destination(d.id, d);
  return new WebDavDestination(d.id, d);
}

export class BackupService {
  readonly destinations: Destination[];
  private timer: { stop(): void; next(): Date | null } | null = null;
  private lastRun: BackupRun | null = null;
  private running = 0;
  // Set while new settings are being stored (and for good once stopped): a
  // backup started then would run next to the rebuilt service, whose folder
  // queues don't know about it.
  private suspended = false;
  // Per destination and instance folder: the last queued upload + retention.
  // Overlapping backups of one instance (a manual run during a scheduled one)
  // take turns, so two retention passes can't each remove the other's new
  // archive and leave none.
  private readonly folderQueues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly cfg: BackupsConfig,
    private readonly fleet: Fleet,
    private readonly audit: AuditLog,
    // The instances an empty selection stands for.
    private readonly implied: () => string[] = () => fleet.names()
  ) {
    this.destinations = cfg.destinations.map(createDestination);
  }

  get configured(): boolean {
    return this.destinations.length > 0;
  }

  start(): void {
    const s = this.cfg.schedule;
    const run = () => {
      const names = this.cfg.instances.length ? this.cfg.instances : this.implied();
      void this.backup(names, 'scheduled', undefined, 'scheduler').catch((err: unknown) => {
        console.error(`backups: scheduled run failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    };
    if (!this.configured) return;
    if (s.type === 'interval') {
      const ms = s.minutes * 60_000;
      let nextAt = Date.now() + ms;
      const h = setInterval(() => {
        nextAt = Date.now() + ms;
        run();
      }, ms);
      h.unref();
      this.timer = { stop: () => { clearInterval(h); }, next: () => new Date(nextAt) };
    } else if (s.type === 'cron') {
      try {
        const cron = new Cron(s.expression, { timezone: s.timezone, protect: true }, run);
        this.timer = { stop: () => { cron.stop(); }, next: () => cron.nextRun() };
      } catch (err) {
        console.error(`backups: invalid schedule: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  stop(): void {
    this.suspended = true;
    this.timer?.stop();
    this.timer = null;
  }

  // Refuses new backups until resume(); runs already going are not touched
  // (check busy first).
  suspend(): void {
    this.suspended = true;
  }

  resume(): void {
    this.suspended = false;
  }

  private pick(ids?: string[]): Destination[] {
    if (!ids || ids.length === 0) return this.destinations;
    const unknown = ids.filter((id) => !this.destinations.some((d) => d.id === id));
    if (unknown.length) throw new Error(`Unknown backup destination(s): ${unknown.join(', ')}`);
    return this.destinations.filter((d) => ids.includes(d.id));
  }

  private destination(id: string): Destination {
    const d = this.destinations.find((x) => x.id === id);
    if (!d) throw new Error('Unknown backup destination');
    return d;
  }

  // Backs up the given instances to the given (default: all) destinations.
  // One result per instance × destination; an export that the instance
  // refuses is reported once with notPermitted.
  async backup(instances: string[], reason: BackupReason, destinationIds?: string[], user = 'system'): Promise<BackupRun> {
    if (this.suspended) throw new Error('The backup settings were being changed, so this was not run. Try again.');
    const destinations = this.pick(destinationIds);
    if (destinations.length === 0) throw new Error('No backup destinations are configured');
    const startedAt = new Date().toISOString();
    const results: BackupResult[] = [];
    this.running++;
    try {
      for (const instance of instances) {
        let zip: Buffer;
        try {
          zip = Buffer.from(await this.fleet.get(instance).exportTeleporter());
        } catch (err) {
          const notPermitted = err instanceof PiholeApiError && err.status === 403;
          results.push({
            instance,
            ok: false,
            notPermitted,
            error: notPermitted
              ? `${instance} doesn't allow exports with its app password (enable webserver.api.app_sudo)`
              : err instanceof Error
                ? err.message
                : String(err),
          });
          continue;
        }
        const encrypted = Boolean(this.cfg.passphrase);
        const data = this.cfg.passphrase ? encrypt(zip, this.cfg.passphrase) : zip;
        const name = buildName({ instanceSlug: instanceSlug(instance), time: new Date(), reason, encrypted, id: newBackupId() });
        await Promise.all(
          destinations.map(async (d) => {
            try {
              await this.inFolder(`${d.id}/${instanceSlug(instance)}`, async () => {
                await d.put(name, data);
                results.push({ instance, destination: d.id, ok: true, name });
                await this.prune(d, instanceSlug(instance), reasonClass(reason), name).catch((err: unknown) => {
                  console.error(`backups: retention on ${d.id} failed: ${err instanceof Error ? err.message : String(err)}`);
                });
              });
            } catch (err) {
              results.push({ instance, destination: d.id, ok: false, error: err instanceof Error ? err.message : String(err) });
            }
          })
        );
      }
    } finally {
      this.running--;
    }
    const run: BackupRun = { startedAt, finishedAt: new Date().toISOString(), reason, results };
    if (!reason.startsWith('pre-sync-')) this.lastRun = run;
    this.audit.record(
      user,
      'backup',
      `${reason}: ${results.filter((r) => r.ok).length} stored`,
      instances.map((instance) => {
        const mine = results.filter((r) => r.instance === instance);
        const ok = mine.some((r) => r.ok);
        return ok ? { instance, ok: true, data: null } : { instance, ok: false, error: mine.map((r) => r.error).join('; ') };
      })
    );
    return run;
  }

  // Keeps the newest keepLast (or keepPreSync) backups of one instance and
  // class, and drops those older than keepDays. Skipped if the listing is
  // incomplete, so a partial view never causes deletions.
  // Runs `op` after every earlier operation queued for the same folder.
  private inFolder<T>(key: string, op: () => Promise<T>): Promise<T> {
    const next = (this.folderQueues.get(key) ?? Promise.resolve()).then(op, op);
    const settled = next.catch(() => undefined);
    this.folderQueues.set(key, settled);
    void settled.then(() => {
      if (this.folderQueues.get(key) === settled) this.folderQueues.delete(key);
    });
    return next;
  }

  // `written` is the backup just made: it always counts as the newest, so
  // retention never removes the recovery point it was called for.
  private async prune(d: Destination, slug: string, cls: 'pre-sync' | 'regular', written: string): Promise<void> {
    const listing = await d.list(slug);
    if (!listing.complete) return;
    const keep = cls === 'pre-sync' ? this.cfg.retention.keepPreSync : this.cfg.retention.keepLast;
    const cutoff = this.cfg.retention.keepDays ? Date.now() - this.cfg.retention.keepDays * 86_400_000 : null;
    const mine = listing.items
      .map((i) => ({ item: i, parsed: parseName(i.name) }))
      .filter((x) => x.parsed && x.parsed.instanceSlug === slug && reasonClass(x.parsed.reason) === cls)
      .sort(
        (a, b) =>
          Number(b.item.name === written) - Number(a.item.name === written) ||
          (b.parsed?.time.getTime() ?? 0) - (a.parsed?.time.getTime() ?? 0)
      );
    const drop = mine.filter((x, idx) => idx >= keep || (idx > 0 && cutoff !== null && (x.parsed?.time.getTime() ?? 0) < cutoff));
    for (const x of drop) await d.remove(x.item.name);
  }

  async overview(configErrors: string[]): Promise<BackupsOverview> {
    const backups: BackupItem[] = [];
    const listErrors: Record<string, string> = {};
    const bySlug = new Map(this.fleet.names().map((n) => [instanceSlug(n), n]));
    await Promise.all(
      this.destinations.map(async (d) => {
        try {
          const listing = await d.list();
          if (!listing.complete) listErrors[d.id] = 'The listing is incomplete.';
          for (const item of listing.items) {
            const p = parseName(item.name);
            if (!p) continue;
            backups.push({
              destination: d.id,
              name: item.name,
              instance: bySlug.get(p.instanceSlug) ?? null,
              instanceSlug: p.instanceSlug,
              time: p.time.toISOString(),
              reason: p.reason,
              encrypted: p.encrypted,
              size: item.size,
            });
          }
        } catch (err) {
          listErrors[d.id] = err instanceof Error ? err.message : String(err);
        }
      })
    );
    backups.sort((a, b) => b.time.localeCompare(a.time) || a.destination.localeCompare(b.destination));
    const destinations: BackupDestinationView[] = this.destinations.map((d) => ({ id: d.id, type: d.type, target: d.describe() }));
    return {
      destinations,
      backups,
      listErrors,
      schedule: this.cfg.schedule,
      nextRun: this.timer?.next()?.toISOString() ?? null,
      retention: this.cfg.retention,
      encryption: Boolean(this.cfg.passphrase),
      configErrors,
      lastRun: this.lastRun,
    };
  }

  // The configured instance a backup was made of; null when it is unknown.
  instanceOf(rawName: string): string | null {
    const name = canonicalName(rawName);
    const slug = name ? parseName(name)?.instanceSlug : undefined;
    return this.fleet.names().find((n) => instanceSlug(n) === slug) ?? null;
  }

  // Returns the plain Teleporter zip (decrypted when needed).
  async fetchArchive(destinationId: string, rawName: string): Promise<{ name: string; zip: Buffer }> {
    const name = canonicalName(rawName);
    if (!name) throw new Error('Invalid backup name');
    const data = await this.destination(destinationId).get(name);
    if (!name.endsWith('.enc')) return { name, zip: data };
    if (!this.cfg.passphrase) throw new Error('This backup is encrypted and no passphrase is configured');
    return { name, zip: decrypt(data, this.cfg.passphrase) };
  }

  // Imports (parts of) a backup into an instance, under the rolling lock and
  // with a health check afterwards. A backup holds the adlists but not their
  // downloaded domains, so restoring adlists also runs gravity.
  async restore(destinationId: string, rawName: string, instance: string, parts: RestoreParts, user: string) {
    const { name, zip } = await this.fetchArchive(destinationId, rawName);
    const arrayBuffer = zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) as ArrayBuffer;
    const results = await this.fleet.exclusive(async () => {
      const imported = await this.fleet.runSequentialLocked((c) => c.importTeleporter(arrayBuffer, parts), [instance], {
        healthCheck: true,
      });
      if (!parts.gravity.adlist) return imported;
      return Promise.all(
        imported.map(async (r): Promise<InstanceResult> => {
          if (!r.ok) return r;
          try {
            await readGravityOutput(await this.fleet.get(r.instance).runGravity());
            return { ...r, data: { gravity: ['updated'] } };
          } catch (err) {
            const e = errorResult(r.instance, err);
            return { instance: r.instance, ok: false, error: `Restored, but the gravity update failed: ${e.ok ? 'unknown error' : e.error}` };
          }
        })
      );
    });
    const from = this.instanceOf(name);
    this.audit.record(user, 'backup.restore', `${destinationId}:${name} → ${instance}`, results, from === null ? [] : [from]);
    return results;
  }

  async remove(destinationId: string, rawName: string, user: string): Promise<void> {
    const name = canonicalName(rawName);
    if (!name) throw new Error('Invalid backup name');
    await this.destination(destinationId).remove(name);
    this.audit.record(user, 'backup.delete', `${destinationId}:${name}`, []);
  }

  get busy(): boolean {
    return this.running > 0;
  }
}
