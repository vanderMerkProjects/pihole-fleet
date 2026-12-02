import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/server/audit.js';
import { loadBackupsConfig } from '../../src/server/backups/config.js';
import { decrypt, encrypt } from '../../src/server/backups/crypto.js';
import { buildName, canonicalName, instanceSlug, parseName } from '../../src/server/backups/naming.js';
import { BackupService } from '../../src/server/backups/service.js';
import type { Fleet } from '../../src/server/fleet/fleet.js';
import { PiholeApiError } from '../../src/server/pihole/client.js';

describe('backup names', () => {
  it('round-trips and rejects anything else', () => {
    const name = buildName({ instanceSlug: 'pi-1', time: new Date('2026-12-02T10:11:12.345Z'), reason: 'pre-sync-job-ab12', encrypted: true });
    expect(name).toBe('pi-1/20261202T101112345Z__pre-sync-job-ab12.zip.enc');
    expect(parseName(name)?.time.toISOString()).toBe('2026-12-02T10:11:12.345Z');
    expect(parseName(name)).toMatchObject({ instanceSlug: 'pi-1', reason: 'pre-sync-job-ab12', encrypted: true });
    for (const bad of ['../etc/passwd', 'pi-1/../../x.zip', 'pi-1/20261202T101112Z__manual.zip/../a', '/abs/x', 'pi-1/x.zip', 'Pi/20261202T101112Z__manual.zip']) {
      expect(canonicalName(bad)).toBeNull();
    }
  });

  it('carries a per-attempt id and still reads names without one', () => {
    const name = buildName({ instanceSlug: 'pi-1', time: new Date('2026-12-02T10:11:12Z'), reason: 'manual', encrypted: false, id: '0a1b2c3d' });
    expect(name).toBe('pi-1/20261202T101112000Z-0a1b2c3d__manual.zip');
    expect(parseName(name)).toMatchObject({ id: '0a1b2c3d', reason: 'manual' });
    expect(canonicalName(name)).toBe(name);
    // Names from earlier versions (whole seconds, no id) keep their exact form.
    expect(canonicalName('pi-1/20261202T101112Z__manual.zip')).toBe('pi-1/20261202T101112Z__manual.zip');
    expect(canonicalName('pi-1/20261202T10111212Z__manual.zip')).toBeNull();
    expect(canonicalName('pi-1/20261202T101112Z-XYZ__manual.zip')).toBeNull();
    expect(() => buildName({ instanceSlug: 'pi-1', time: new Date(), reason: 'manual', encrypted: false, id: '../x' })).toThrow();
  });

  it('makes safe folder names from instance names, distinct for distinct names', () => {
    expect(instanceSlug('pihole1')).toBe('pihole1');
    expect(instanceSlug('Raspberry Pi #2')).toMatch(/^raspberry-pi-2-[0-9a-f]{6}$/);
    expect(instanceSlug('../x')).toMatch(/^x-[0-9a-f]{6}$/);
    const names = ['Pi Hole', 'pi-hole', 'PI HOLE', 'pi hole', '!!!', '???', 'a'.repeat(80), `${'a'.repeat(80)}b`];
    const slugs = names.map(instanceSlug);
    expect(new Set(slugs).size).toBe(names.length);
    for (const s of slugs) expect(buildName({ instanceSlug: s, time: new Date(), reason: 'manual', encrypted: false })).toBeTruthy();
  });
});

describe('backup schedule', () => {
  it('rejects intervals beyond what a timer can hold, and unusable cron schedules', () => {
    const long = loadBackupsConfig({ schedule: { type: 'interval', minutes: 43_200 } }, {}, null);
    expect(long.schedule).toEqual({ type: 'manual' });
    expect(long.errors.join(' ')).toMatch(/schedule/i);
    expect(loadBackupsConfig({ schedule: { type: 'interval', minutes: 35_791 } }, {}, null).schedule).toEqual({ type: 'interval', minutes: 35_791 });
    const tz = loadBackupsConfig(undefined, { BACKUP_SCHEDULE: '0 3 * * *', BACKUP_TIMEZONE: 'Mars/Olympus' }, null);
    expect(tz.schedule).toEqual({ type: 'manual' });
    expect(tz.errors.join(' ')).toMatch(/time zone/);
    expect(loadBackupsConfig(undefined, { BACKUP_SCHEDULE: 'not a cron' }, null).errors.join(' ')).toMatch(/cron/);
  });
});

describe('backup encryption', () => {
  it('round-trips and refuses a wrong passphrase', () => {
    const data = Buffer.from('PK\u0003\u0004 pretend zip');
    const enc = encrypt(data, 'correct horse');
    expect(enc.subarray(0, 6).toString()).toBe('PFENC1');
    expect(decrypt(enc, 'correct horse').equals(data)).toBe(true);
    expect(() => decrypt(enc, 'wrong')).toThrow(/passphrase/);
  });
});

describe('backups config', () => {
  it('builds destinations from env shortcuts and defaults to DATA_DIR/backups', () => {
    const env = {
      BACKUP_S3_BUCKET: 'b',
      BACKUP_S3_ENDPOINT: 'https://s3.example',
      BACKUP_S3_ACCESS_KEY_ID: 'id',
      BACKUP_S3_SECRET_ACCESS_KEY: 'secret',
      BACKUP_WEBDAV_URL: 'https://dav.example/pihole',
      BACKUP_KEEP_LAST: '5',
    };
    const cfg = loadBackupsConfig(undefined, env, '/data');
    expect(cfg.destinations.map((d) => [d.id, d.type])).toEqual([
      ['s3', 's3'],
      ['webdav', 'webdav'],
    ]);
    expect(cfg.destinations.at(0)).toMatchObject({ forcePathStyle: true });
    expect(cfg.retention.keepLast).toBe(5);
    expect(loadBackupsConfig(undefined, {}, '/data').destinations).toEqual([{ id: 'local', type: 'local', path: '/data/backups' }]);
    expect(loadBackupsConfig(undefined, {}, null).destinations).toEqual([]);
  });

  it('reports incomplete S3 credentials instead of failing later', () => {
    const cfg = loadBackupsConfig({ destinations: [{ id: 'x', type: 's3', bucket: 'b' }] }, {}, null);
    expect(cfg.errors.join(' ')).toMatch(/accessKeyId and secretAccessKey/);
  });
});

// Minimal stand-in for the fleet: exports a fixed "zip" or refuses.
function fakeFleet(refuse: string[] = []): Fleet {
  return {
    names: () => ['a', 'b'],
    get: (name: string) => ({
      exportTeleporter: async () => {
        if (refuse.includes(name)) throw new PiholeApiError('Unable to export configuration', 403, 'forbidden');
        return new TextEncoder().encode(`zip of ${name}`).buffer;
      },
    }),
  } as unknown as Fleet;
}

describe('backup service (local destination)', () => {
  const service = (dir: string, extra: Record<string, string> = {}, refuse: string[] = []) =>
    new BackupService(loadBackupsConfig(undefined, { BACKUP_DIR: dir, ...extra }, null), fakeFleet(refuse), new AuditLog());

  it('stores owner-only files and keeps only the configured number per class', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-bk-'));
    const svc = service(dir, { BACKUP_KEEP_LAST: '2', BACKUP_KEEP_PRE_SYNC: '1' });
    for (let i = 0; i < 3; i++) {
      await svc.backup(['a'], 'manual');
      await new Promise((r) => setTimeout(r, 5)); // names have millisecond resolution
    }
    await svc.backup(['a'], 'pre-sync-job-1');
    await svc.backup(['a'], 'pre-sync-job-1');
    const files = readdirSync(join(dir, 'a')).sort();
    expect(files.filter((f) => f.includes('__manual'))).toHaveLength(2);
    expect(files.filter((f) => f.includes('__pre-sync'))).toHaveLength(1);
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'a', files.at(0) ?? '')).mode & 0o777).toBe(0o600);
    }
  }, 20_000);

  it('refuses new backups while suspended for a settings change, and for good once stopped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-bk-'));
    const svc = service(dir);
    svc.suspend();
    await expect(svc.backup(['a'], 'manual')).rejects.toThrow(/being changed/);
    svc.resume();
    expect((await svc.backup(['a'], 'manual')).results.every((r) => r.ok)).toBe(true);
    svc.stop();
    await expect(svc.backup(['a'], 'manual')).rejects.toThrow(/being changed/);
  });

  it('keeps every backup taken in the same second, also when they run at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-bk-'));
    const svc = service(dir, { BACKUP_KEEP_LAST: '10' });
    const runs = await Promise.all([svc.backup(['a'], 'manual'), svc.backup(['a'], 'manual'), svc.backup(['a'], 'manual')]);
    for (const run of runs) expect(run.results.every((r) => r.ok)).toBe(true);
    const names = runs.flatMap((run) => run.results.map((r) => r.name));
    expect(new Set(names).size).toBe(3);
    const files = readdirSync(join(dir, 'a'));
    expect(files.filter((f) => f.endsWith('.zip'))).toHaveLength(3);
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);
  });

  it('leaves a backup when overlapping runs prune at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-bk-'));
    const svc = service(dir, { BACKUP_KEEP_LAST: '1' });
    const runs = await Promise.all([1, 2, 3, 4].map(() => svc.backup(['a'], 'manual')));
    for (const run of runs) expect(run.results.every((r) => r.ok)).toBe(true);
    expect(readdirSync(join(dir, 'a')).filter((f) => f.endsWith('.zip'))).toHaveLength(1);
    expect(svc.busy).toBe(false);
  });

  it('never prunes the backup it was run for, even when another one looks newer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-bk-'));
    // An existing backup whose time is later than now (clock skew, or two
    // backups in the same millisecond): retention must still keep the new one.
    const future = buildName({ instanceSlug: 'a', time: new Date(Date.now() + 60_000), reason: 'pre-sync-job-1', encrypted: false, id: 'ffffffff' });
    mkdirSync(join(dir, 'a'), { recursive: true });
    writeFileSync(join(dir, ...future.split('/')), 'old');
    const svc = service(dir, { BACKUP_KEEP_PRE_SYNC: '1' });
    const run = await svc.backup(['a'], 'pre-sync-job-1');
    const written = run.results.at(0)?.name ?? '';
    expect(readdirSync(join(dir, 'a'))).toEqual([written.split('/').at(1)]);
  });

  it('reports instances that refuse exports, and encrypts when a passphrase is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-bk-'));
    const svc = service(dir, { BACKUP_PASSPHRASE: 'pw' }, ['b']);
    const run = await svc.backup(['a', 'b'], 'manual');
    expect(run.results.find((r) => r.instance === 'b')).toMatchObject({ ok: false, notPermitted: true });
    const stored = run.results.find((r) => r.instance === 'a' && r.ok);
    expect(stored?.name).toMatch(/\.zip\.enc$/);
    const back = await svc.fetchArchive('local', stored?.name ?? '');
    expect(back.zip.toString()).toBe('zip of a');
  });
});
