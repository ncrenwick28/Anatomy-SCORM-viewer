import { describe, expect, it } from 'vitest';
import { moveItem } from '../../src/shared/reorder';

describe('moveItem', () => {
  const l = ['a', 'b', 'c', 'd'];
  it('moves down and up', () => {
    expect(moveItem(l, 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveItem(l, 3, 0)).toEqual(['d', 'a', 'b', 'c']);
    expect(moveItem(l, 1, 2)).toEqual(['a', 'c', 'b', 'd']);
  });
  it('clamps the destination and ignores bad sources', () => {
    expect(moveItem(l, 0, 99)).toEqual(['b', 'c', 'd', 'a']);
    expect(moveItem(l, 2, -5)).toEqual(['c', 'a', 'b', 'd']);
    expect(moveItem(l, 7, 0)).toBe(l);
    expect(moveItem(l, 1, 1)).toBe(l);
  });
  it('does not mutate the input', () => {
    moveItem(l, 0, 3);
    expect(l).toEqual(['a', 'b', 'c', 'd']);
  });
});
