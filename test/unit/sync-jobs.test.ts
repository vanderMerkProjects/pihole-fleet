import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import type { SyncJob } from '../../src/shared/types.js';
import { Sites } from '../../src/server/sites.js';
import { Store } from '../../src/server/store.js';
import { changedBy, JobRepository, jobInputSchema, revisionOf, settingsSourceOf } from '../../src/server/sync/jobs.js';
import { SyncService } from '../../src/server/sync/service.js';

describe('sync job schema', () => {
  it('fills defaults for a minimal job', () => {
    const job = jobInputSchema.parse({ name: 'x', mode: 'one-way', source: 'a' });
    expect(job.schedule).toEqual({ type: 'manual' });
    expect(job.resources.domains).toEqual({ enabled: true, include: [], exclude: [] });
    expect(job.deletionLimit).toEqual({ maxFraction: 0.5 });
    expect(job.teleporter.config).toBe(false);
    expect(job.gravity).toBe('on-adlist-change');
  });

  it('accepts boolean shorthand for resources', () => {
    const job = jobInputSchema.parse({ name: 'x', mode: 'two-way', resources: { dnsHosts: false } });
    expect(job.resources.dnsHosts.enabled).toBe(false);
    expect(job.resources.lists.enabled).toBe(true);
  });

  it('requires a source for one-way and teleporter jobs', () => {
    expect(jobInputSchema.safeParse({ name: 'x', mode: 'one-way' }).success).toBe(false);
    expect(jobInputSchema.safeParse({ name: 'x', mode: 'teleporter' }).success).toBe(false);
    expect(jobInputSchema.safeParse({ name: 'x', mode: 'two-way' }).success).toBe(true);
  });

  it('reports bad config jobs instead of loading them', () => {
    const repo = new JobRepository(
      [
        { id: 'ok', name: 'ok', mode: 'one-way', source: 'a' },
        { id: 'Bad Id', name: 'x', mode: 'two-way' },
        { id: 'ghost', name: 'x', mode: 'one-way', source: 'nope' },
        { id: 'ok', name: 'dup', mode: 'two-way' },
      ],
      ['a', 'b'],
      null
    );
    expect(repo.configJobs.map((j) => j.id)).toEqual(['ok']);
    expect(repo.configErrors.join('\n')).toMatch(/sync.jobs\[1\].*id/);
    expect(repo.configErrors.join('\n')).toMatch(/unknown instance "nope"/);
    expect(repo.configErrors.join('\n')).toMatch(/duplicate id "ok"/);
  });
});

describe('job validation', () => {
  it('gives every resource its own filter arrays', () => {
    const a = jobInputSchema.parse({ name: 'a', mode: 'two-way' });
    const b = jobInputSchema.parse({ name: 'b', mode: 'two-way' });
    a.resources.domains.include.push('x');
    expect(a.resources.lists.include).toEqual([]);
    expect(b.resources.domains.include).toEqual([]);
  });

  it('rejects unusable cron schedules and unknown time zones on save', async () => {
    const store = await Store.open(mkdtempSync(join(tmpdir(), 'jobs-')));
    const repo = new JobRepository([], ['a', 'b'], store);
    const job = (schedule: unknown) => ({ name: 'x', mode: 'two-way', schedule });
    await expect(repo.create(job({ type: 'cron', expression: '0 3 * * *', timezone: 'Mars/Olympus' }))).rejects.toThrow(/time zone/);
    await expect(repo.create(job({ type: 'cron', expression: '99 99 * * *' }))).rejects.toThrow(/cron/);
    await expect(repo.create(job({ type: 'cron', expression: '0 3 * * *', timezone: 'Europe/Amsterdam' }))).resolves.toBeTruthy();
    const cfg = new JobRepository([{ id: 'c', name: 'c', mode: 'two-way', schedule: { type: 'cron', expression: '0 3 30 2 *' } }], ['a'], null);
    expect(cfg.configErrors.join(' ')).toMatch(/never runs/);
  });

  it('refuses to save a settings part that would copy nothing', async () => {
    const store = await Store.open(mkdtempSync(join(tmpdir(), 'jobs-')));
    const repo = new JobRepository([], ['a', 'b'], store);
    const job = (settings: unknown, mode = 'one-way') => ({ name: 'x', mode, source: mode === 'two-way' ? null : 'a', settings });
    await expect(repo.create(job({ enabled: true }))).rejects.toThrow(/settings\.include/);
    await expect(repo.create(job({ enabled: true, include: ['dns.*'] }, 'two-way'))).rejects.toThrow(/settings\.source/);
    // A two-way job may name its settings source as the job's source.
    await expect(repo.create({ ...job({ enabled: true, include: ['dns.*'] }, 'two-way'), source: 'a' })).resolves.toBeTruthy();
    const saved = await repo.create(job({ enabled: true, include: ['dns.*'] }));
    await expect(repo.update(saved.id, job({ enabled: true, include: [] }))).rejects.toThrow(/settings\.include/);
    await expect(repo.create(job({ enabled: false }))).resolves.toBeTruthy();
    await expect(repo.create(job({ enabled: true }, 'teleporter'))).resolves.toBeTruthy();
  });

  it('keeps running the rest of an existing job whose settings part copies nothing', async () => {
    const store = await Store.open(mkdtempSync(join(tmpdir(), 'jobs-')));
    const old = { name: 'x', mode: 'one-way', source: 'a', settings: { enabled: true } };
    await store.write('sync-jobs', [{ id: 'job-old', ...old }]);
    const repo = new JobRepository([{ id: 'from-file', ...old }], ['a', 'b'], store);
    await repo.load();
    expect(repo.all().map((j) => j.job.id)).toEqual(['from-file', 'job-old']);
    expect(repo.problems('job-old')).toEqual([]);
    expect(repo.configErrors.join()).toMatch(/copies no settings/);
  });

  it('keeps the live jobs unchanged when a save fails, and applies concurrent saves in order', async () => {
    const store = await Store.open(mkdtempSync(join(tmpdir(), 'jobs-')));
    const repo = new JobRepository([], ['a', 'b'], store);
    const job = await repo.create({ name: 'x', mode: 'one-way', source: 'a', instances: ['b'] });
    const write = vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('disk full'));
    await expect(repo.update(job.id, { name: 'x', mode: 'one-way', source: 'b', instances: ['a'] })).rejects.toThrow(/disk full/);
    expect(repo.get(job.id)?.job.source).toBe('a');
    write.mockRejectedValueOnce(new Error('disk full'));
    await expect(repo.create({ name: 'y', mode: 'two-way' })).rejects.toThrow(/disk full/);
    write.mockRejectedValueOnce(new Error('disk full'));
    await expect(repo.remove(job.id)).rejects.toThrow(/disk full/);
    expect(repo.all().map((j) => j.job.id)).toEqual([job.id]);
    write.mockRestore();

    const [, second] = await Promise.all([
      repo.update(job.id, { name: 'first', mode: 'two-way' }),
      repo.update(job.id, { name: 'second', mode: 'two-way' }),
    ]);
    expect(repo.get(job.id)?.job.name).toBe(second.name);
    const reloaded = new JobRepository([], ['a', 'b'], store);
    await reloaded.load();
    expect(reloaded.get(job.id)?.job.name).toBe('second');
  });

  it('keeps stored jobs that no longer validate, flagged, and never drops stored records on save', async () => {
    const store = await Store.open(mkdtempSync(join(tmpdir(), 'jobs-')));
    const good = { id: 'job-good', name: 'good', mode: 'two-way', instances: ['a', 'b'] };
    const renamed = { id: 'job-renamed', name: 'renamed', mode: 'one-way', source: 'old-name' };
    const garbage = { id: 'job-garbage', mode: 'sideways' };
    await store.write('sync-jobs', [good, renamed, garbage]);
    const repo = new JobRepository([], ['a', 'b'], store);
    await repo.load();
    expect(repo.all().map((j) => j.job.id)).toEqual(['job-good', 'job-renamed']);
    expect(repo.problems('job-renamed').join(' ')).toMatch(/unknown instance "old-name"/);
    expect(repo.problems('job-good')).toEqual([]);
    expect(repo.errors().join(' ')).toMatch(/can't be read/);
    await repo.remove('job-good');
    const saved = await store.read<{ id: string }[]>('sync-jobs', []);
    expect(saved.map((j) => j.id)).toEqual(['job-renamed', 'job-garbage']);
    await repo.update('job-renamed', { name: 'renamed', mode: 'one-way', source: 'a' });
    expect(repo.problems('job-renamed')).toEqual([]);
  });
});

describe('what a job changes', () => {
  const { sites } = Sites.resolve({ list: [], assigned: new Map() }, undefined, ['a', 'b']);
  const job = (extra: object) => ({ id: 'j', ...jobInputSchema.parse({ name: 'j', mode: 'one-way', source: 'a', gravity: 'never', ...extra }) }) as SyncJob;
  const settings = { enabled: true, source: 'b', include: ['dns.upstreams'] };

  it('counts the source when gravity or settings reach it', () => {
    expect(changedBy(job({}), sites)).toEqual(['b']);
    expect(changedBy(job({ gravity: 'always' }), sites)).toEqual(['a', 'b']);
    expect(changedBy(job({ settings }), sites)).toEqual(['a', 'b']);
    expect(changedBy(job({ settings, instances: ['b'] }), sites)).toEqual(['b']);
    expect(changedBy(job({ mode: 'two-way' }), sites)).toEqual(['a', 'b']);
  });

  it('ignores the settings part of a teleporter job', () => {
    expect(settingsSourceOf(job({ mode: 'teleporter', settings }))).toBe(null);
    expect(settingsSourceOf(job({ settings }))).toBe('b');
  });

  it('has a revision that changes with the job and with its instances', () => {
    const more = Sites.resolve({ list: [], assigned: new Map() }, undefined, ['a', 'b', 'c']).sites;
    expect(revisionOf(job({}), sites)).toBe(revisionOf(job({}), sites));
    expect(revisionOf(job({ instances: ['b'] }), sites)).not.toBe(revisionOf(job({}), sites));
    expect(revisionOf(job({}), more)).not.toBe(revisionOf(job({}), sites));
  });

  it('checks who may change a job against the job as it is by then', async () => {
    const repo = new JobRepository([], ['a', 'b'], await Store.open(mkdtempSync(join(tmpdir(), 'allowed-'))));
    const { id } = await repo.create({ name: 'x', mode: 'one-way', source: 'a' });
    const allowed = () => {
      if (repo.get(id)?.job.source !== 'a') throw new Error('Unknown job');
    };
    const moved = repo.update(id, { name: 'moved', mode: 'one-way', source: 'b' });
    const edit = repo.update(id, { name: 'edit', mode: 'one-way', source: 'a' }, allowed);
    const remove = repo.remove(id, allowed);
    await moved;
    await expect(edit).rejects.toThrow('Unknown job');
    await expect(remove).rejects.toThrow('Unknown job');
    expect(repo.get(id)?.job.name).toBe('moved');
  });

  it('refuses a save that was waiting when another repository took over', async () => {
    const repo = new JobRepository([], ['a', 'b'], await Store.open(mkdtempSync(join(tmpdir(), 'closed-'))));
    const swap = repo.change(async () => {
      await Promise.resolve();
      repo.close();
    });
    const late = repo.create({ name: 'late', mode: 'two-way' });
    await swap;
    await expect(late).rejects.toThrow(/just changed/);
  });
});

describe('scheduler', () => {
  it("keeps other jobs' next run when one job changes", async () => {
    vi.useFakeTimers();
    try {
      const store = await Store.open(mkdtempSync(join(tmpdir(), 'sched-')));
      const repo = new JobRepository([], ['a', 'b'], store);
      const svc = new SyncService(repo, { run: () => Promise.reject(new Error('not in this test')) } as never, store, 10, Sites.resolve({ list: [], assigned: new Map() }, undefined, ['a', 'b']).sites);
      await svc.start();
      const hourly = await svc.create({ name: 'hourly', mode: 'two-way', schedule: { type: 'interval', minutes: 60 } });
      const next = hourly.nextRun;
      expect(next).toBeTruthy();
      vi.advanceTimersByTime(50 * 60_000);
      await svc.create({ name: 'manual', mode: 'two-way' });
      const other = await svc.create({ name: 'other', mode: 'two-way', schedule: { type: 'interval', minutes: 5 } });
      await svc.update(other.id, { name: 'other', mode: 'two-way', schedule: { type: 'interval', minutes: 10 } });
      expect(svc.overview().jobs.find((j) => j.id === hourly.id)?.nextRun).toBe(next);
      svc.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('backup destinations in jobs', () => {
  it('rejects unknown backup destination ids', () => {
    const repo = new JobRepository(
      [
        { id: 'ok', name: 'ok', mode: 'two-way', backup: { destinations: ['nas'] } },
        { id: 'typo', name: 'x', mode: 'two-way', backup: { destinations: ['nsa'] } },
      ],
      ['a', 'b'],
      null,
      ['nas', 's3']
    );
    expect(repo.configJobs.map((j) => j.id)).toEqual(['ok']);
    expect(repo.configErrors.join(' ')).toMatch(/unknown backup destination "nsa"/);
  });
});

describe('documented examples', () => {
  it('config.example.yml sync jobs are valid', () => {
    const cfg = parse(readFileSync('config.example.yml', 'utf8')) as { sync: { jobs: unknown[] } };
    const repo = new JobRepository(cfg.sync.jobs, ['primary', 'secondary'], null);
    expect(repo.configErrors).toEqual([]);
    expect(repo.configJobs).toHaveLength(1);
  });

  it('docs/sync.md YAML examples are valid', () => {
    const md = readFileSync('docs/sync.md', 'utf8');
    const blocks = [...md.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1] ?? '');
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      const doc = parse(block) as { sync: { jobs: unknown[] } };
      const repo = new JobRepository(doc.sync.jobs, ['primary', 'secondary'], null);
      expect(repo.configErrors).toEqual([]);
    }
  });
});
