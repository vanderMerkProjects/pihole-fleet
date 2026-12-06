import { describe, expect, it } from 'vitest';
import { TtlCache } from '../../src/server/fleet/cache.js';

describe('TtlCache', () => {
  const clock = () => {
    const c = { t: 1000, now: () => c.t };
    return c;
  };

  it('reuses a result until it expires', async () => {
    const c = clock();
    const cache = new TtlCache<number>(60_000, c.now);
    let loads = 0;
    const load = () => Promise.resolve(++loads);
    expect(await cache.get('7d:a', load)).toBe(1);
    c.t += 59_999;
    expect(await cache.get('7d:a', load)).toBe(1);
    c.t += 1;
    expect(await cache.get('7d:a', load)).toBe(2);
  });

  it('keeps keys apart', async () => {
    const cache = new TtlCache<string>(60_000, clock().now);
    expect(await cache.get('7d:a', () => Promise.resolve('a7'))).toBe('a7');
    expect(await cache.get('30d:a', () => Promise.resolve('a30'))).toBe('a30');
    expect(await cache.get('7d:b', () => Promise.resolve('b7'))).toBe('b7');
    expect(await cache.get('7d:a', () => Promise.resolve('again'))).toBe('a7');
  });

  it('shares one load between concurrent callers', async () => {
    const cache = new TtlCache<number>(60_000, clock().now);
    let loads = 0;
    let release: (n: number) => void = () => undefined;
    const load = () => {
      loads++;
      return new Promise<number>((r) => {
        release = r;
      });
    };
    const first = cache.get('k', load);
    const second = cache.get('k', load);
    release(42);
    expect(await Promise.all([first, second])).toEqual([42, 42]);
    expect(loads).toBe(1);
  });

  it('does not keep a failed load', async () => {
    const cache = new TtlCache<number>(60_000, clock().now);
    await expect(cache.get('k', () => Promise.reject(new Error('down')))).rejects.toThrow('down');
    expect(await cache.get('k', () => Promise.resolve(1))).toBe(1);
  });

  it('drops expired entries', async () => {
    const c = clock();
    const cache = new TtlCache<number>(1000, c.now);
    await cache.get('a', () => Promise.resolve(1));
    await cache.get('b', () => Promise.resolve(2));
    c.t += 1000;
    await cache.get('c', () => Promise.resolve(3));
    expect(cache.size).toBe(1);
  });
});
