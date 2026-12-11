import { describe, expect, it } from 'vitest';

import {
  type GutterMark,
  confirmGutters,
  detectGutter,
  gutterStripWidth,
} from './gutterMatch';

const mark = (side: GutterMark['side'], inset = 10): GutterMark => ({
  side,
  inset,
});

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
    expect(detectGutter(pixels, height)).toMatchObject({ side: 'right' });
    drawFrame(10);
    expect(detectGutter(pixels, height)).toBeUndefined();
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
});
