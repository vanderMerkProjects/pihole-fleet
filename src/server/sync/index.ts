// Wires persistence, job repository, engine and scheduler together. Opening
// the data directory is async, so routes wait on `ready`.

import type { AuditLog } from '../audit.js';
import type { AppConfig } from '../config.js';
import type { Fleet } from '../fleet/fleet.js';
import type { BackupService } from '../backups/service.js';
import { Store } from '../store.js';
import { SyncEngine } from './engine.js';
import { JobRepository } from './jobs.js';
import { SyncService } from './service.js';

export class SyncModule {
  readonly ready: Promise<SyncService>;
  private service: SyncService | null = null;
  // stop() may come while the data directory is still being opened (an
  // instance change replaces the module): it must not start schedules then.
  private stopped = false;

  constructor(cfg: AppConfig, fleet: Fleet, audit: AuditLog, backups: BackupService | null) {
    this.ready = this.init(cfg, fleet, audit, backups);
  }

  private async init(cfg: AppConfig, fleet: Fleet, audit: AuditLog, backups: BackupService | null): Promise<SyncService> {
    let store: Store | null = null;
    let persistenceError: string | undefined;
    if (cfg.dataDir) {
      try {
        store = await Store.open(cfg.dataDir);
      } catch (err) {
        persistenceError = `DATA_DIR ${cfg.dataDir} is not writable: ${err instanceof Error ? err.message : String(err)}`;
        console.error(`sync: ${persistenceError}`);
      }
    } else {
      persistenceError = 'DATA_DIR is not set, so jobs can only come from the config file and two-way sync is unavailable.';
    }
    const repo = new JobRepository(cfg.syncJobs, fleet.names(), store, backups?.destinations.map((d) => d.id) ?? [], cfg.sites);
    for (const e of repo.configErrors) console.error(`sync: ${e}`);
    const engine = new SyncEngine({ cfg, fleet, store, audit, backups });
    const service = new SyncService(repo, engine, store, cfg.limits.syncRunHistory, cfg.sites, persistenceError);
    if (this.isStopped()) return service;
    await service.start();
    this.service = service;
    if (this.isStopped()) service.stop();
    return service;
  }

  private isStopped(): boolean {
    return this.stopped;
  }

  stop(): void {
    this.stopped = true;
    this.service?.stop();
  }

  get busy(): boolean {
    return this.service?.busy ?? false;
  }
}
