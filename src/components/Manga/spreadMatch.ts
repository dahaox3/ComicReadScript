import { type GutterProfile } from './gutterMatch';

/** Low-resolution luminance profiles from the two outermost strips of a page. */
export type PageEdges = {
  width: number;
  height: number;
  left: Edge;
  right: Edge;
  gutter?: GutterProfile;
};

type Edge = { outer: Uint8Array; inner: Uint8Array };
type Direction = 'rtl' | 'ltr';

export const edgeHeight = 192;

const measure = (a: Uint8Array, b: Uint8Array, shift: number) => {
  let sumA = 0;
  let sumB = 0;
  let sqA = 0;
  let sqB = 0;
  let cross = 0;
  let delta = 0;
  let gSqA = 0;
  let gSqB = 0;
  let gCross = 0;
  let matchingChanges = 0;
  let bands = 0;
  let count = 0;
  // Ignore page corners and compare both tonal structure and local transitions.
  for (let i = 8; i < a.length - 8; i += 1) {
    const j = i + shift;
    const x = a[i];
    const y = b[j];
    const dx = a[i + 2] - a[i - 2];
    const dy = b[j + 2] - b[j - 2];
    sumA += x;
    sumB += y;
    sqA += x * x;
    sqB += y * y;
    cross += x * y;
    delta += Math.abs(x - y);
    gSqA += dx * dx;
    gSqB += dy * dy;
    gCross += dx * dy;
    if (Math.min(Math.abs(dx), Math.abs(dy)) >= 16 && dx * dy > 0) {
      matchingChanges += 1;
      bands |= 1 << Math.floor((i * 4) / a.length);
    }
    count += 1;
  }
  const varianceA = sqA - (sumA * sumA) / count;
  const varianceB = sqB - (sumB * sumB) / count;
  const bandCount = [1, 2, 4, 8].filter((bit) => bands & bit).length;
  if (
    Math.min(varianceA, varianceB) < 28 ** 2 * count ||
    matchingChanges < 22 ||
    bandCount < 3
  )
    return 0;

  const luma =
    (cross - (sumA * sumB) / count) / Math.sqrt(varianceA * varianceB);
  const gradient = gCross / Math.sqrt(gSqA * gSqB);
  const error = delta / count;
  if (luma < 0.93 || gradient < 0.79 || error > 28) return 0;
  return luma * 0.45 + gradient * 0.45 + (1 - error / 128) * 0.1;
};

const matchEdges = (a: Edge, b: Edge) => {
  let score = 0;
  for (let shift = -2; shift <= 2; shift += 1) {
    const outer = measure(a.outer, b.outer, shift);
    if (outer === 0) continue;
    const inner = measure(a.inner, b.inner, shift);
    if (inner === 0) continue;
    score = Math.max(score, (outer + inner) / 2 - Math.abs(shift) * 0.008);
  }
  return score;
};

export const spreadScore = (a: PageEdges, b: PageEdges, dir: Direction) => {
  if (
    Math.min(a.height, b.height) / Math.max(a.height, b.height) < 0.93 ||
    Math.abs(a.width / a.height - b.width / b.height) > 0.055
  )
    return 0;
  const forward = matchEdges(
    dir === 'rtl' ? a.left : a.right,
    dir === 'rtl' ? b.right : b.left,
  );
  if (forward < 0.9) return 0;
  const opposite = matchEdges(
    dir === 'rtl' ? a.right : a.left,
    dir === 'rtl' ? b.left : b.right,
  );
  return forward - opposite >= 0.05 ? forward : 0;
};

/** Overlapping seams need a clear winner. A page can only belong to one spread. */
export const confidentSpreads = (
  scores: ReadonlyMap<number, number>,
  fixed: ReadonlySet<number>,
) => {
  const starts = new Set<number>();
  for (const [index, score] of scores) {
    if (
      fixed.has(index) ||
      fixed.has(index - 1) ||
      fixed.has(index + 1) ||
      score - Math.max(scores.get(index - 1) ?? 0, scores.get(index + 1) ?? 0) <
        0.05
    )
      continue;
    starts.add(index);
  }
  return starts;
};
