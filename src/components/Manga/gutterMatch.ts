export type GutterSide = 'left' | 'right';
export type GutterMark = { side: GutterSide; inset: number };

export const gutterSamplesAcrossPage = 200;
export const gutterStripWidth = 24;

export const luminanceAt = (rgba: Uint8ClampedArray, index: number) =>
  (54 * rgba[index] + 183 * rgba[index + 1] + 19 * rgba[index + 2]) >> 8;

/** Find a frame line that consistently starts immediately after the margin. */
const findFrame = (
  rgba: Uint8ClampedArray,
  height: number,
  side: GutterSide,
) => {
  const strip = gutterStripWidth;
  const bands = Array.from({ length: 4 }, () => new Uint16Array(strip));
  const rows = height - 16;
  for (let y = 8; y < height - 8; y += 1) {
    const line = y * 2 * strip;
    for (let x = 0; x < strip; x += 1) {
      const column = side === 'left' ? x : 2 * strip - 1 - x;
      if (luminanceAt(rgba, (line + column) * 4) > 184) continue;
      bands[Math.floor(((y - 8) * 4) / rows)][x] += 1;
      break;
    }
  }

  let inset = 0;
  let coverage = 0;
  for (let x = 5; x < strip - 2; x += 1) {
    const group = bands.map((band) => band[x - 1] + band[x] + band[x + 1]);
    if (group.filter((count) => count >= rows * 0.095).length < 3) continue;
    const fraction = group.reduce((total, count) => total + count, 0) / rows;
    if (fraction <= coverage) continue;
    inset = x;
    coverage = fraction;
  }
  return { inset, coverage };
};

export const detectGutter = (rgba: Uint8ClampedArray, height: number) => {
  const left = findFrame(rgba, height, 'left');
  const right = findFrame(rgba, height, 'right');
  if (Math.abs(left.coverage - right.coverage) < 0.16) return;
  const side: GutterSide = left.coverage > right.coverage ? 'left' : 'right';
  const frame = side === 'left' ? left : right;
  if (frame.coverage < 0.58) return;
  return { side, inset: frame.inset };
};

type PageMark = [index: number, mark: GutterMark];

const phase = ([index, { side }]: PageMark) =>
  (side === 'left' ? 0 : 1) ^ (index % 2);

/** A repeated inset on alternating pages distinguishes a binding margin from a panel border. */
export const confirmGutters = (marks: ReadonlyMap<number, GutterMark>) => {
  const confirmed = new Map<number, GutterSide>();
  const run: PageMark[] = [];

  const finishRun = () => {
    if (run.length < 4) return;
    const leftCount = run.filter(([, mark]) => mark.side === 'left').length;
    if (leftCount < 2 || run.length - leftCount < 2) return;
    for (const [index, { side }] of run) confirmed.set(index, side);
  };

  for (const entry of [...marks].toSorted(([a], [b]) => a - b)) {
    const [first] = run;
    const last = run.at(-1);
    if (
      first &&
      last &&
      (entry[0] - last[0] > 3 ||
        phase(entry) !== phase(first) ||
        Math.abs(entry[1].inset - first[1].inset) > 3)
    ) {
      finishRun();
      run.length = 0;
    }
    run.push(entry);
  }
  finishRun();
  return confirmed;
};
