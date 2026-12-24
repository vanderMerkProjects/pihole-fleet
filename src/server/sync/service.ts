// Owns sync jobs at runtime: schedules them (interval or cron), runs them on
// demand, keeps run history, and reports status for the UI.

import { Cron } from 'croner';
import type { SyncJob, SyncJobView, SyncOverview, SyncRun } from '../../shared/types.js';
import type { Store } from '../store.js';
import type { SyncEngine } from './engine.js';
import type { Sites } from '../sites.js';
import { changedBy, involvedIn, type JobRepository, participantsOf, revisionOf } from './jobs.js';

interface Timer {
  stop(): void;
  next(): Date | null;
  // The schedule this timer was made for.
  schedule: string;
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
    private readonly sites: Sites,
    private readonly persistenceError?: string
  ) {}

  async start(): Promise<void> {
    await this.repo.load();
    if (this.store) this.runs = await this.store.read<SyncRun[]>('sync-runs', []);
    this.reschedule();
  }

  // Runs something no job may change during.
  hold<T>(fn: () => Promise<T>): Promise<T> {
    return this.repo.change(fn);
  }

  stop(): void {
    this.repo.close();
    for (const t of this.timers.values()) t.stop();
    this.timers.clear();
  }

  // Brings timers in line with the jobs: a timer is only replaced when its
  // job's schedule changed, so editing one job never moves another job's
  // next run.
  reschedule(): void {
    const wanted = new Map<string, SyncJob>();
    for (const { job } of this.repo.all()) {
      if (job.enabled && job.schedule.type !== 'manual' && this.repo.problems(job.id).length === 0) wanted.set(job.id, job);
    }
    for (const [id, timer] of this.timers) {
      const job = wanted.get(id);
      if (!job || timer.schedule !== JSON.stringify(job.schedule)) {
        timer.stop();
        this.timers.delete(id);
      }
    }
    for (const [id, job] of wanted) {
      if (this.timers.has(id)) continue;
      const timer = this.createTimer(job);
      if (timer) this.timers.set(id, timer);
    }
  }

  private createTimer(job: SyncJob): Timer | null {
    const s = job.schedule;
    const schedule = JSON.stringify(s);
    if (s.type === 'interval') {
      const ms = s.minutes * 60_000;
      let nextAt = Date.now() + ms;
      const handle = setInterval(() => {
        nextAt = Date.now() + ms;
        void this.trigger(job.id, 'schedule');
      }, ms);
      handle.unref();
      return { stop: () => { clearInterval(handle); }, next: () => new Date(nextAt), schedule };
    }
    if (s.type === 'cron') {
      try {
        const cron = new Cron(s.expression, { timezone: s.timezone, protect: true }, () => {
          void this.trigger(job.id, 'schedule');
        });
        return { stop: () => { cron.stop(); }, next: () => cron.nextRun(), schedule };
      } catch (err) {
        console.error(`sync: job ${job.id} has an invalid cron schedule: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return null;
  }

  private async trigger(id: string, trigger: 'schedule' | 'manual'): Promise<void> {
    try {
      await this.runJob(id, { dryRun: false, trigger, user: 'scheduler' });
    } catch (err) {
      console.error(`sync: job ${id} failed to start: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // A job is running (instance changes wait until none is).
  get busy(): boolean {
    return this.running.size > 0;
  }

  async runJob(id: string, opts: { dryRun: boolean; trigger: 'schedule' | 'manual'; user: string; revision?: string }): Promise<SyncRun> {
    const entry = this.repo.get(id);
    if (!entry) throw new Error('Unknown job');
    const problems = this.repo.problems(id);
    if (problems.length) throw new Error(`This job needs fixing before it can run: ${problems.join('; ')}`);
    if (this.running.has(id)) throw new Error('This job is already running');
    if (opts.revision !== undefined && opts.revision !== revisionOf(entry.job, this.sites)) {
      throw new Error('This job has changed since you confirmed it. Check it and run it again.');
    }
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
      participants: participantsOf(job, this.sites),
      changes: changedBy(job, this.sites),
      revision: revisionOf(job, this.sites),
      running: this.running.has(job.id),
      nextRun: this.timers.get(job.id)?.next()?.toISOString() ?? null,
      problems: this.repo.problems(job.id),
      lastRun: this.runs.find((r) => r.jobId === job.id && !r.dryRun) ?? null,
    };
  }

  // Every instance a job reads or writes; undefined for an unknown job.
  involved(id: string): string[] | undefined {
    const entry = this.repo.get(id);
    return entry && involvedIn(entry.job, this.sites);
  }

  overview(): SyncOverview {
    return {
      persistence: Boolean(this.store),
      persistenceError: this.persistenceError,
      configErrors: this.repo.errors(),
      jobs: this.repo.all().map(({ job, managedBy }) => this.view(job, managedBy)),
    };
  }

  async create(input: unknown): Promise<SyncJobView> {
    const job = await this.repo.create(input);
    this.reschedule();
    return this.view(job, 'ui');
  }

  async update(id: string, input: unknown, allowed?: () => void): Promise<SyncJobView> {
    if (this.running.has(id)) throw new Error('Wait until the job has finished running');
    const job = await this.repo.update(id, input, allowed);
    this.reschedule();
    return this.view(job, 'ui');
  }

  async remove(id: string, allowed?: () => void): Promise<void> {
    if (this.running.has(id)) throw new Error('Wait until the job has finished running');
    await this.repo.remove(id, allowed);
    if (this.store) await this.store.remove(`sync-state-${id}`);
    this.reschedule();
  }
}
