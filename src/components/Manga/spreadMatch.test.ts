import { describe, expect, it } from 'vitest';

import {
  type PageEdges,
  confidentSpreads,
  edgeHeight,
  spreadScore,
} from './spreadMatch';

const profile = (seed: number) =>
  Uint8Array.from({ length: edgeHeight }, (_, y) =>
    Math.round(
      125 +
        55 * Math.sin(y / 5 + (seed * y) / 31) +
        52 * Math.cos(y / 12 - (seed * y) / 41),
    ),
  );
const blank = new Uint8Array(edgeHeight).fill(255);
const page = (left: Uint8Array, right: Uint8Array): PageEdges => ({
  width: 580,
  height: 850,
  left: { outer: left, inner: left },
  right: { outer: right, inner: right },
});

describe('split spreads', () => {
  it('matches detailed, slightly offset seams in the chosen reading direction', () => {
    const seam = profile(2);
    const shifted = seam.map((_, index) =>
      Math.min(255, (seam[index + 1] ?? 0) + 7),
    );
    const a = page(seam, profile(5));
    const b = page(profile(8), shifted);
    expect(spreadScore(a, b, 'rtl')).toBeGreaterThan(0.9);
    expect(spreadScore(a, b, 'ltr')).toBe(0);
    expect(spreadScore(b, a, 'ltr')).toBeGreaterThan(0.9);
  });

  it('rejects white gutters, unrelated artwork and two-sided ambiguity', () => {
    const a = profile(2);
    const b = profile(4);
    expect(spreadScore(page(blank, a), page(b, blank), 'rtl')).toBe(0);
    expect(spreadScore(page(a, b), page(profile(1), profile(9)), 'rtl')).toBe(
      0,
    );
    expect(spreadScore(page(a, b), page(b, a), 'rtl')).toBe(0);
  });

  it('requires a clear winner between overlapping candidates', () => {
    const scores = new Map([
      [1, 0.95],
      [2, 0.94],
      [5, 0.93],
      [8, 0.96],
      [9, 0.9],
    ]);
    expect([...confidentSpreads(scores, new Set([4]))]).toStrictEqual([8]);
  });
});
