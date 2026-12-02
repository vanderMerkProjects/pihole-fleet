import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../../src/server/store.js';

describe('store', () => {
  it('applies concurrent writes to one document in call order, without failures or leftovers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-'));
    const store = await Store.open(dir);
    await Promise.all(Array.from({ length: 25 }, (_, i) => store.write('sync-jobs', { i })));
    expect(await store.read('sync-jobs', null)).toEqual({ i: 24 });
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('takes the value as it was when write was called', async () => {
    const store = await Store.open(mkdtempSync(join(tmpdir(), 'store-')));
    const value = { n: 1 };
    const pending = store.write('doc', value);
    value.n = 2;
    await pending;
    expect(await store.read('doc', null)).toEqual({ n: 1 });
  });
});
