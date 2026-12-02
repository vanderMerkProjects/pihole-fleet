// Owns sync jobs at runtime: schedules them (interval or cron), runs them on
// demand, keeps run history, and reports status for the UI.

import { Cron } from 'croner';
import type { SyncJob, SyncJobView, SyncOverview, SyncRun } from '../../shared/types.js';
import type { Store } from '../store.js';
import type { SyncEngine } from './engine.js';
import type { JobRepository } from './jobs.js';

interface Timer {
  stop(): void;
  next(): Date | null;
}

export class SyncService {
  private readonly timers = new Map<string, Timer>();
  private readonly running = new Set<string>();
  private runs: SyncRun[] = [];

  constructor(
    private readonly repo: JobRepository,
    private readonly engine: SyncEngine,
    private readonly store: Store | null,
    private readonly historySize: number,
    private readonly persistenceError?: string
  ) {}

  async start(): Promise<void> {
    await this.repo.load();
    if (this.store) this.runs = await this.store.read<SyncRun[]>('sync-runs', []);
    this.reschedule();
  }

  stop(): void {
    for (const t of this.timers.values()) t.stop();
    this.timers.clear();
  }

  // (Re)creates timers for every enabled, scheduled job.
  reschedule(): void {
    this.stop();
    for (const { job } of this.repo.all()) {
      if (!job.enabled) continue;
      const s = job.schedule;
      if (s.type === 'interval') {
        const ms = s.minutes * 60_000;
        let nextAt = Date.now() + ms;
        const handle = setInterval(() => {
          nextAt = Date.now() + ms;
          void this.trigger(job.id, 'schedule');
        }, ms);
        handle.unref();
        this.timers.set(job.id, { stop: () => { clearInterval(handle); }, next: () => new Date(nextAt) });
      } else if (s.type === 'cron') {
        try {
          const cron = new Cron(s.expression, { timezone: s.timezone, protect: true }, () => {
            void this.trigger(job.id, 'schedule');
          });
          this.timers.set(job.id, { stop: () => { cron.stop(); }, next: () => cron.nextRun() });
        } catch (err) {
          console.error(`sync: job ${job.id} has an invalid cron schedule: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  private async trigger(id: string, trigger: 'schedule' | 'manual'): Promise<void> {
    try {
      await this.runJob(id, { dryRun: false, trigger, user: 'scheduler' });
    } catch (err) {
      console.error(`sync: job ${id} failed to start: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async runJob(id: string, opts: { dryRun: boolean; trigger: 'schedule' | 'manual'; user: string }): Promise<SyncRun> {
    const entry = this.repo.get(id);
    if (!entry) throw new Error('Unknown job');
    if (this.running.has(id)) throw new Error('This job is already running');
    this.running.add(id);
    try {
      const run = await this.engine.run(entry.job, opts);
      await this.record(run);
      return run;
    } finally {
      this.running.delete(id);
    }
  }

  private async record(run: SyncRun): Promise<void> {
    this.runs = [run, ...this.runs].slice(0, this.historySize);
    if (this.store) {
      try {
        await this.store.write('sync-runs', this.runs);
      } catch (err) {
        console.error(`sync: could not save run history: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    console.log(JSON.stringify({ sync: true, job: run.jobId, status: run.status, dryRun: run.dryRun, message: run.message }));
  }

  history(jobId?: string): SyncRun[] {
    return jobId ? this.runs.filter((r) => r.jobId === jobId) : this.runs;
  }

  private view(job: SyncJob, managedBy: 'ui' | 'config'): SyncJobView {
    return {
      ...job,
      managedBy,
      running: this.running.has(job.id),
      nextRun: this.timers.get(job.id)?.next()?.toISOString() ?? null,
      lastRun: this.runs.find((r) => r.jobId === job.id && !r.dryRun) ?? null,
    };
  }

  overview(): SyncOverview {
    return {
      persistence: Boolean(this.store),
      persistenceError: this.persistenceError,
      configErrors: this.repo.configErrors,
      jobs: this.repo.all().map(({ job, managedBy }) => this.view(job, managedBy)),
    };
  }

  async create(input: unknown): Promise<SyncJobView> {
    const job = await this.repo.create(input);
    this.reschedule();
    return this.view(job, 'ui');
  }

  async update(id: string, input: unknown): Promise<SyncJobView> {
    if (this.running.has(id)) throw new Error('Wait until the job has finished running');
    const job = await this.repo.update(id, input);
    this.reschedule();
    return this.view(job, 'ui');
  }

  async remove(id: string): Promise<void> {
    if (this.running.has(id)) throw new Error('Wait until the job has finished running');
    await this.repo.remove(id);
    if (this.store) await this.store.remove(`sync-state-${id}`);
    this.reschedule();
  }
}
