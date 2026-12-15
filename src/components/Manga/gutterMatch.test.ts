import { describe, expect, it } from 'vitest';

import {
  type GutterProfile,
  type GutterSide,
  confirmGutters,
  gutterStripWidth,
  measureGutters,
} from './gutterMatch';

const frame = (inset: number, coverage = 0.85) => ({ inset, coverage });
const mark = (side: GutterSide, inset = 10): GutterProfile =>
  side === 'left'
    ? { left: [frame(inset)], right: [] }
    : { left: [], right: [frame(inset)] };

describe('binding margins', () => {
  it('finds a stable first frame and ignores equally strong frames on both sides', () => {
    const height = 192;
    const width = 2 * gutterStripWidth;
    const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
    const drawFrame = (x: number) => {
      for (let y = 16; y < height - 16; y += 1) {
        const offset = (y * width + x) * 4;
        pixels.fill(24, offset, offset + 3);
      }
    };
    drawFrame(width - 11);
    expect(measureGutters(pixels, height)).toMatchObject({
      left: [],
      right: expect.arrayContaining([expect.objectContaining({ inset: 10 })]),
    });
    drawFrame(10);
    const symmetric = measureGutters(pixels, height)!;
    expect(
      confirmGutters(
        new Map([
          [0, symmetric],
          [1, symmetric],
          [2, symmetric],
          [3, symmetric],
        ]),
      ).size,
    ).toBe(0);
  });

  it('aligns a white opener with black gutters after a gap in the frames', () => {
    const height = 192;
    const width = 2 * gutterStripWidth;
    const measure = (side: GutterSide, dark: boolean, rows = height) => {
      const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
      for (let y = 0; y < rows; y += 1) {
        for (let x = 0; x < 13; x += 1) {
          const column = side === 'left' ? x : width - 1 - x;
          const offset = (y * width + column) * 4;
          if (dark || x === 12) pixels.fill(12, offset, offset + 3);
        }
      }
      return measureGutters(pixels, height);
    };
    const right = measure('right', false)!;
    const darkLeft = measure('left', true)!;
    const darkRight = measure('right', true)!;
    const evidence = new Map([
      [0, right],
      [4, right],
      [7, darkLeft],
      [8, darkRight],
      [9, darkLeft],
    ]);
    expect([...confirmGutters(evidence)]).toStrictEqual([
      [4, 'right'],
      [7, 'left'],
      [8, 'right'],
      [9, 'left'],
    ]);
    evidence.set(2, { left: [], right: [frame(12, 0.56)] });
    expect(confirmGutters(evidence).get(0)).toBe('right');
    expect(confirmGutters(evidence).has(2)).toBe(false);
    evidence.set(2, { left: [frame(12, 0.56)], right: [] });
    expect(confirmGutters(evidence).has(0)).toBe(false);
    expect(measure('left', true, 145)).toBeUndefined();
  });

  it('does not count weak frames as votes or chain them across a long gap', () => {
    const weak = { left: [], right: [frame(10, 0.55)] };
    const evidence = new Map([
      [0, mark('right')],
      [1, mark('left')],
      [2, weak],
      [3, mark('left')],
    ]);
    expect(confirmGutters(evidence).size).toBe(0);
    evidence.delete(1);
    evidence.delete(3);
    evidence.set(4, weak);
    evidence.set(6, mark('right'));
    evidence.set(7, mark('left'));
    evidence.set(9, mark('left'));
    expect(confirmGutters(evidence).size).toBe(0);
  });

  it('requires two pages on each side and a repeated frame inset', () => {
    const evidence = new Map([
      [0, mark('right')],
      [1, mark('left', 9)],
      [3, mark('left')],
      [4, mark('right', 11)],
    ]);
    expect([...confirmGutters(evidence)]).toStrictEqual([
      [0, 'right'],
      [1, 'left'],
      [3, 'left'],
      [4, 'right'],
    ]);
    evidence.set(4, mark('right', 20));
    expect(confirmGutters(evidence).size).toBe(0);
  });

  it('can confirm a new phase later in a chapter without changing the earlier one', () => {
    const evidence = new Map([
      [0, mark('right')],
      [1, mark('left')],
      [2, mark('right')],
      [3, mark('left')],
      [4, mark('left')],
      [5, mark('right')],
      [6, mark('left')],
      [7, mark('right')],
    ]);
    expect([...confirmGutters(evidence).values()]).toStrictEqual([
      'right',
      'left',
      'right',
      'left',
      'left',
      'right',
      'left',
      'right',
    ]);
  });

  it('keeps the recurring binding edge when an outer frame is stronger on a page', () => {
    const evidence = new Map([
      [0, mark('right')],
      [1, mark('left', 9)],
      [3, mark('right', 21)],
      [4, { left: [frame(21, 0.7)], right: [frame(10, 0.76)] }],
      [5, mark('left', 11)],
      [6, mark('right', 9)],
      [7, mark('left', 10)],
    ]);
    expect([...confirmGutters(evidence)]).toStrictEqual([
      [0, 'right'],
      [1, 'left'],
      [4, 'right'],
      [5, 'left'],
      [6, 'right'],
      [7, 'left'],
    ]);
  });

  it('leaves the page unassigned when distinct insets support both layouts', () => {
    const right = { left: [frame(20)], right: [frame(10)] };
    const left = { left: [frame(10)], right: [frame(20)] };
    const evidence = new Map([
      [0, right],
      [1, left],
      [2, right],
      [3, left],
    ]);
    expect(confirmGutters(evidence).size).toBe(0);
  });
});
