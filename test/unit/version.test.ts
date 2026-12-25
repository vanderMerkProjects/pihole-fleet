import { describe, expect, it, vi } from 'vitest';
import { buildInfo, VersionChecker } from '../../src/server/version.js';

const commit = 'a'.repeat(40);

describe('version status', () => {
  it('asks nothing for a development build, or when checking is off', async () => {
    const get = vi.fn();
    expect(await new VersionChecker(buildInfo({}), get).view()).toMatchObject({ name: null, state: 'unknown' });
    expect(await new VersionChecker(buildInfo({ PF_COMMIT: commit, UPDATE_CHECK: 'false' }), get).view()).toMatchObject({ name: 'aaaaaaa', state: 'unknown' });
    expect(buildInfo({ PF_COMMIT: '../../evil', PF_VERSION: 'main' })).toMatchObject({ commit: null, tag: null });
    expect(get).not.toHaveBeenCalled();
  });

  it('counts the commits on main since this build, and remembers the answer', async () => {
    const get = vi.fn().mockResolvedValue({ ahead_by: 3 });
    const v = new VersionChecker(buildInfo({ PF_COMMIT: commit }), get);
    expect(await v.view()).toMatchObject({ name: 'aaaaaaa', state: 'outdated', behind: 3 });
    await v.view();
    expect(get).toHaveBeenCalledTimes(1);
    expect(await new VersionChecker(buildInfo({ PF_COMMIT: commit }), () => Promise.resolve({ ahead_by: 0 })).view()).toMatchObject({ state: 'current' });
  });

  it('compares a tagged build with the latest release', async () => {
    const at = (tag: string) => new VersionChecker(buildInfo({ PF_COMMIT: commit, PF_VERSION: tag }), () => Promise.resolve({ tag_name: 'v1.1.0' })).view();
    expect(await at('v1.1.0')).toMatchObject({ name: 'v1.1.0', state: 'current' });
    expect(await at('v1.0.0')).toMatchObject({ name: 'v1.0.0', state: 'outdated', behind: null });
    expect(await at('v1.1.0-rc1')).toMatchObject({ state: 'outdated' });
    // Built before its release is out.
    expect(await at('v1.10.0')).toMatchObject({ state: 'current' });
    expect(await at('v1.2.0-rc1')).toMatchObject({ state: 'current' });
    expect(await at('v2')).toMatchObject({ state: 'unknown' });
  });

  it('says nothing when GitHub cannot be reached, and tries again after an hour', async () => {
    let now = 0;
    const get = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ahead_by: 0 });
    const v = new VersionChecker(buildInfo({ PF_COMMIT: commit }), get, () => now);
    expect(await v.view()).toMatchObject({ state: 'unknown' });
    now += 30 * 60_000;
    expect(await v.view()).toMatchObject({ state: 'unknown' });
    now += 31 * 60_000;
    expect(await v.view()).toMatchObject({ state: 'current' });
  });
});
