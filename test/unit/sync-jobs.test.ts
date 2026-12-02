import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { JobRepository, jobInputSchema } from '../../src/server/sync/jobs.js';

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
