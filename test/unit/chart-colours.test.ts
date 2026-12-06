import { describe, expect, it } from 'vitest';
import { assignSlots } from '../../src/web/chartColours.js';

describe('chart colour slots', () => {
  it('gives new series the lowest free slots in key order', () => {
    expect(Object.fromEntries(assignSlots(new Map(), ['c', 'a', 'b'], 6))).toEqual({ a: 0, b: 1, c: 2 });
  });

  it('keeps the slots of series that stay when others come and go', () => {
    const first = assignSlots(new Map(), ['10.0.0.1', '10.0.0.2', '10.0.0.3'], 6);
    // 10.0.0.1 drops out and 10.0.0.7 comes in: the others keep their colour,
    // and the newcomer takes the freed slot.
    const next = assignSlots(first, ['10.0.0.7', '10.0.0.3', '10.0.0.2'], 6);
    expect(next.get('10.0.0.2')).toBe(first.get('10.0.0.2'));
    expect(next.get('10.0.0.3')).toBe(first.get('10.0.0.3'));
    expect(next.get('10.0.0.7')).toBe(first.get('10.0.0.1'));
  });

  it('is stable when nothing changes', () => {
    const first = assignSlots(new Map(), ['b', 'a'], 6);
    expect(assignSlots(first, ['a', 'b'], 6)).toEqual(first);
  });
});
