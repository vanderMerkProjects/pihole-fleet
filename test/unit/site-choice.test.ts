import { describe, expect, it } from 'vitest';
import { sitesShown } from '../../src/web/siteChoice.js';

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
