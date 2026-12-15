export type GutterSide = 'left' | 'right';
type Frame = { inset: number; coverage: number };
export type GutterProfile = { left: Frame[]; right: Frame[] };

export const gutterSamplesAcrossPage = 200;
export const gutterStripWidth = 24;
const minInset = 5;
const maxInset = gutterStripWidth - 3;

export const luminanceAt = (rgba: Uint8ClampedArray, index: number) =>
  (54 * rgba[index] + 183 * rgba[index + 1] + 19 * rgba[index + 2]) >> 8;

/** Find frame lines that consistently start immediately after a margin. */
const findFrames = (
  rgba: Uint8ClampedArray,
  height: number,
  side: GutterSide,
) => {
  const strip = gutterStripWidth;
  const bands = Array.from({ length: 4 }, () => new Uint16Array(strip));
  const rows = height - 16;
  const edge = side === 'left' ? 0 : 2 * strip - 1;
  const step = side === 'left' ? 1 : -1;
  // Flashbacks often have solid black gutters. Require a consistently dark
  // edge so isolated panels with heavy ink cannot reverse the contrast.
  let darkRows = 0;
  for (let y = 8; y < height - 8; y += 1) {
    if (luminanceAt(rgba, (y * 2 * strip + edge) * 4) <= 32) darkRows += 1;
  }
  const dark = darkRows >= rows * 0.85;
  for (let y = 8; y < height - 8; y += 1) {
    const start = y * 2 * strip + edge;
    for (let x = 0; x < strip; x += 1) {
      const luma = luminanceAt(rgba, (start + step * x) * 4);
      if ((dark ? 255 - luma : luma) > 184) continue;
      bands[Math.floor(((y - 8) * 4) / rows)][x] += 1;
      break;
    }
  }

  const frames: Frame[] = [];
  for (let x = minInset; x <= maxInset; x += 1) {
    const group = bands.map((band) => band[x - 1] + band[x] + band[x + 1]);
    if (group.filter((count) => count >= rows * 0.095).length < 3) continue;
    const coverage = group.reduce((total, count) => total + count, 0) / rows;
    if (coverage >= 0.42) frames.push({ inset: x, coverage });
  }
  return frames;
};

export const measureGutters = (
  rgba: Uint8ClampedArray,
  height: number,
): GutterProfile | undefined => {
  const left = findFrames(rgba, height, 'left');
  const right = findFrames(rgba, height, 'right');
  if (left.length > 0 || right.length > 0) return { left, right };
};

type PageMark = [index: number, side: GutterSide];

const phase = ([index, side]: PageMark) =>
  (side === 'left' ? 0 : 1) ^ (index % 2);

const coverageNear = (frames: readonly Frame[], inset: number) => {
  let coverage = 0;
  for (const frame of frames)
    if (Math.abs(frame.inset - inset) <= 2)
      coverage = Math.max(coverage, frame.coverage);
  return coverage;
};

/** Check the same inset on neighboring pages before choosing their binding sides. */
export const confirmGutters = (
  profiles: ReadonlyMap<number, GutterProfile>,
) => {
  const confirmed = new Map<number, GutterSide | null>();
  if (profiles.size < 4) return new Map<number, GutterSide>();
  const pages = [...profiles].toSorted(([a], [b]) => a - b);

  const finishRun = (run: PageMark[]) => {
    if (run.length < 4) return;
    const leftCount = run.filter(([, side]) => side === 'left').length;
    if (leftCount < 2 || run.length - leftCount < 2) return;
    for (const [index, side] of run) {
      const earlier = confirmed.get(index);
      confirmed.set(
        index,
        earlier === undefined || earlier === side ? side : null,
      );
    }
  };

  for (let inset = minInset; inset <= maxInset; inset += 1) {
    const run: PageMark[] = [];
    let bridge: PageMark | undefined;
    for (const [index, profile] of pages) {
      const left = coverageNear(profile.left, inset);
      const right = coverageNear(profile.right, inset);
      if (Math.abs(left - right) < 0.16) continue;
      const entry: PageMark = [index, left > right ? 'left' : 'right'];
      const last = run.at(-1);
      // A partly obscured frame can bridge two strong marks of the same
      // phase, but never votes for a layout or extends another weak mark.
      if (Math.max(left, right) < 0.58) {
        if (last && index - last[0] <= 3 && phase(entry) === phase(last))
          bridge = entry;
        continue;
      }
      if (
        last &&
        (index - (bridge ?? last)[0] > 3 || phase(entry) !== phase(last))
      ) {
        finishRun(run);
        run.length = 0;
      }
      run.push(entry);
      bridge = undefined;
    }
    finishRun(run);
  }

  return new Map(
    [...confirmed]
      .filter((entry): entry is PageMark => entry[1] !== null)
      .toSorted(([a], [b]) => a - b),
  );
};
