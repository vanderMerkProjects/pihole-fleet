import { describe, expect, it } from 'vitest';
import { emptyMeansAll, sitesShown } from '../../src/web/siteChoice.js';

const site = (id: string) => ({ id, name: id, instances: [`${id}-1`] });

describe('sites shown', () => {
  const view = { sites: [site('a'), site('b'), site('c')], default: 'b' };
  it('starts at the default site, never at all of them', () => {
    expect(sitesShown(view, null)).toEqual(['b']);
    expect(sitesShown({ ...view, default: null }, null)).toEqual(['a']);
    expect(sitesShown({ sites: [], default: null }, null)).toEqual([]);
  });
  it('keeps the choice in the usual order, without sites that are gone', () => {
    expect(sitesShown(view, ['c', 'a'])).toEqual(['a', 'c']);
    expect(sitesShown(view, ['a', 'gone'])).toEqual(['a']);
    expect(sitesShown(view, ['gone'])).toEqual(['b']);
    expect(sitesShown(view, [])).toEqual(['b']);
  });
});

describe('an empty selection', () => {
  const at = (...sites: (string | null)[]) => sites.map((s) => ({ site: s }));
  it('means every instance only while the original site holds them all', () => {
    expect(emptyMeansAll({ sites: [site('a')], original: 'a', instances: at('a', 'a') })).toBe(true);
    // The original site is empty, gone, or doesn't have every instance.
    expect(emptyMeansAll({ sites: [site('a'), site('b')], original: 'a', instances: at('b', 'b') })).toBe(false);
    expect(emptyMeansAll({ sites: [site('b')], original: null, instances: at('b') })).toBe(false);
    expect(emptyMeansAll({ sites: [site('a')], original: 'a', instances: at('a', null) })).toBe(false);
  });
});
