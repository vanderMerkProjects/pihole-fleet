import { describe, expect, it } from 'vitest';
import { latestOnly } from '../../src/web/latest.js';

const later = <T>(value: T, ms: number) =>
  new Promise<T>((resolve) => {
    setTimeout(() => {
      resolve(value);
    }, ms);
  });

describe('latestOnly', () => {
  it('drops an older answer that arrives after a newer one', async () => {
    const start = latestOnly();
    let shown = 'nothing';
    const load = async (value: string, ms: number) => {
      const current = start();
      const v = await later(value, ms);
      if (current()) shown = v;
    };
    // The first load (before a write finished) is slow; the reload after the
    // write is fast. The stale first answer must not replace the fresh one.
    await Promise.all([load('before write', 30), load('after write', 5)]);
    expect(shown).toBe('after write');
  });

  it('keeps the answer when no newer request started', async () => {
    const start = latestOnly();
    const current = start();
    await later(null, 1);
    expect(current()).toBe(true);
  });
});
