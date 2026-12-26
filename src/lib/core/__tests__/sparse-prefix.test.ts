import { expect, it } from 'vitest';
import { FenwickTree } from '../fenwick';
import { VirtualizerEngine } from '../virtualizer';

it('matches zero padding across short builds and updates in spare capacity', () => {
  for (const capacity of [0, 1, 13, 32, 67]) {
    const tree = new FenwickTree(capacity);
    const padded = new FenwickTree(capacity);
    for (const n of [capacity, 0, 1, 2, 3, 7, 8, 9, 15, 16, 17, capacity, 5]) {
      if (n > capacity) continue;
      const values = Array.from({ length: n }, (_, i) => i % 3 ? i / 10 : 0);
      tree.build(values);
      const full = new Float64Array(capacity);
      full.set(values);
      padded.build(full);

      const check = () => {
        expect(tree.total()).toBe(padded.total());
        for (let i = 0; i < capacity; i++) {
          const sum = padded.query(i);
          expect(tree.query(i)).toBe(sum);
          expect(tree.lowerBound(sum)).toBe(padded.lowerBound(sum));
          expect(tree.upperBound(sum)).toBe(padded.upperBound(sum));
        }
      };
      check();
      if (n < capacity) {
        for (const index of [n, capacity - 1]) {
          tree.update(index, 1.25);
          padded.update(index, 1.25);
        }
        check();
      }
    }
  }
});

it('validates finite values in short builds', () => {
  const tree = new FenwickTree(64);
  for (const value of [NaN, Infinity, -Infinity]) {
    expect(() => tree.build([0, value])).toThrow(RangeError);
  }
});

it('preserves offsets through sparse edits, resets and growth across parents', () => {
  const engine = new VirtualizerEngine({
    estimateHeight: 4, overscanTop: 0, overscanBottom: 0, tailCount: 0,
  });
  const rows: number[] = [];
  const check = () => {
    let offset = 0;
    expect(engine.getCount()).toBe(rows.length);
    for (const [i, height] of rows.entries()) {
      expect(engine.getOffsetForIndex(i)).toBe(offset);
      if (height > 0 && offset > 0) expect(engine.findIndexForOffset(offset)).toBe(i);
      offset += height;
    }
    expect(engine.getTotalHeight()).toBe(offset);
  };
  const resize = (count: number) => {
    engine.setCount(count);
    rows.splice(count);
    while (rows.length < count) rows.push(4);
    check();
  };

  resize(128);
  for (const keep of [0, 1, 5, 12, 29, 61]) {
    resize(keep);
    engine.resetHeights();
    rows.fill(4);
    check();
    const at = Math.floor(keep / 2);
    engine.bulkInsert(at, [0, NaN, 2.5], [4, 7, 4]);
    rows.splice(at, 0, 0, 7, 2.5);
    check();
    engine.setHeight(at + 1, 0);
    rows[at + 1] = 0;
    check();
    resize(128);
    engine.resetHeights();
    rows.fill(4);
    rows[at + 1] = 7;
    check();
    engine.replaceHeights(rows.fill(4));
    check();
  }
  resize(129);
});
