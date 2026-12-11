import { createEffectOn, requestIdleCallback } from 'helper';
import { downloadImg } from 'request';
import { createSignal } from 'solid-js';

import {
  type GutterProfile,
  type GutterSide,
  confirmGutters,
  gutterSamplesAcrossPage,
  gutterStripWidth,
  luminanceAt,
  measureGutters,
} from '../gutterMatch';
import {
  type PageEdges,
  confidentSpreads,
  edgeHeight,
  spreadScore,
} from '../spreadMatch';
import { type State, store } from '../store';
import { type ComicImg, type PageList } from '../store/image';
import { getImgEle, getImgIndexs } from './helper';
import { getOriginalBytes } from './imageLoad/state';
import { activeImgIndex } from './memo/img';
import { pageNum } from './memo/options';

type Direction = State['option']['dir'];
type SavedPair = {
  index: number;
  first: string;
  second: string;
  dir: Direction;
  rejected: boolean;
};
type SavedWide = { src: string; width: number; height: number };
type SavedGutter = { src: string; side: GutterSide };
type SavedLayout = {
  pairs: SavedPair[];
  wide: Record<number, SavedWide>;
  gutters?: Record<number, SavedGutter>;
};
type OriginalObservation = {
  element?: HTMLImageElement;
  onSize?: (width: number, height: number) => void;
};

const newLayout = (): SavedLayout => ({ pairs: [], wide: {} });
const [savedLayout, setSavedLayout] = createSignal(newLayout());
const [spreadEvidenceVersion, advanceSpreadEvidence] = createSignal(0);
export { spreadEvidenceVersion };

let chapterKey = '';
let chapterUrls: string[] = [];
let chapterSources: string[] = [];
let sampleScheduled = false;
let lastCandidateCheck = '';
const sources = new Map<string, PageEdges | null>();
const queued = new Map<string, OriginalObservation>();
const sampling = new Map<string, AbortController>();
const maxConcurrentSamples = 3;
const seamScores = {
  rtl: new Map<number, number>(),
  ltr: new Map<number, number>(),
};

const scoreSeam = (index: number) => {
  const first = chapterUrls[index];
  const second = chapterUrls[index + 1];
  const a = sources.get(first);
  const b = sources.get(second);
  if (first === second || !a || !b) return;
  for (const dir of ['rtl', 'ltr'] as const) {
    const score = spreadScore(a, b, dir);
    if (score > 0) seamScores[dir].set(index, score);
  }
};

const sourceIdentity = (src: string) => {
  if (!src) return '';
  try {
    const url = new URL(src, document.baseURI);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return src;
    url.hash = '';
    const signedKeys = [...url.searchParams.keys()].filter((name) =>
      /^(?:x-amz-|x-goog-)/iu.test(name),
    );
    for (const name of signedKeys) url.searchParams.delete(name);
    return url.href;
  } catch {
    return src;
  }
};

export const canAutoAlign = (state: State) =>
  state.option.autoSpreadAlignment &&
  !state.option.scrollMode.enabled &&
  !state.isMobile &&
  state.imgList.length > 1 &&
  pageNum() === 2;

export const beginSpreadChapter = (id: string | undefined, urls: string[]) => {
  if (id === undefined)
    id = JSON.stringify([
      location.pathname,
      location.search,
      location.hash,
      sourceIdentity(urls[0] ?? ''),
    ]);
  const key = `ComicRead.spreadAlignment.v1.${id}`;
  if (
    key === chapterKey &&
    urls.length === chapterUrls.length &&
    urls.every((url, index) => url === chapterUrls[index])
  )
    return false;

  if (key === chapterKey) {
    const remaining = new Set(urls);
    for (const url of sources.keys())
      if (!remaining.has(url)) sources.delete(url);
  } else {
    sources.clear();
    let restored = newLayout();
    try {
      const saved = JSON.parse(
        localStorage.getItem(key) ?? 'null',
      ) as SavedLayout | null;
      if (saved && Array.isArray(saved.pairs) && saved.wide) restored = saved;
    } catch {
      // Reading works without persistent storage.
    }
    setSavedLayout(restored);
  }

  chapterKey = key;
  chapterUrls = [...urls];
  chapterSources = urls.map(sourceIdentity);
  seamScores.rtl.clear();
  seamScores.ltr.clear();
  for (let index = 0; index < urls.length - 1; index += 1) scoreSeam(index);
  cancelSamples();
  lastCandidateCheck = '';
  advanceSpreadEvidence((version) => version + 1);
  return true;
};

const saveLayout = (data: SavedLayout) => {
  setSavedLayout(data);
  try {
    localStorage.setItem(chapterKey, JSON.stringify(data));
  } catch {
    // Keep using the in-memory layout when storage is unavailable.
  }
};

const chapterPairs = (dir: Direction) =>
  savedLayout().pairs.filter(
    ({ index, first, second, dir: savedDir }) =>
      savedDir === dir &&
      first === chapterSources[index] &&
      second === chapterSources[index + 1],
  );

export const alignedSpreads = (dir: Direction) =>
  new Set(
    chapterPairs(dir)
      .filter(({ rejected }) => !rejected)
      .map(({ index }) => index),
  );

export const gutterSlots = (dir: Direction) => {
  const slots = new Map<number, 0 | 1>();
  const firstSide = dir === 'rtl' ? 'left' : 'right';
  for (const [key, { src, side }] of Object.entries(
    savedLayout().gutters ?? {},
  )) {
    const index = Number(key);
    if (src === chapterSources[index])
      slots.set(index, side === firstSide ? 0 : 1);
  }
  return slots;
};

export const rejectSpread = (index: number, dir: Direction) => {
  const pair = chapterPairs(dir).find(
    (match) => match.index === index && !match.rejected,
  );
  if (!pair) return false;
  const data = savedLayout();
  const pairs = [...data.pairs];
  pairs[pairs.indexOf(pair)] = { ...pair, rejected: true };
  saveLayout({ ...data, pairs });
  return true;
};

export const savedWidePage = (index: number) => {
  const page = savedLayout().wide[index];
  if (page?.src === chapterSources[index]) return page;
};

export const rememberWidePages = (state: State, pageList: PageList) => {
  const data = savedLayout();
  const wide = { ...data.wide };
  let changed = false;
  for (const [index] of pageList) {
    const img = state.imgMap[state.imgList[index]];
    const src = chapterSources[index];
    if (
      !src ||
      wide[index]?.src === src ||
      (img?.type !== 'wide' && img?.type !== 'long') ||
      !img.width ||
      !img.height
    )
      continue;
    wide[index] = { src, width: img.width, height: img.height };
    changed = true;
  }
  if (changed) saveLayout({ ...data, wide });
};

const recognizedGutters = (directPairs: readonly SavedPair[]) => {
  const blocked = new Set<number>();
  for (const { index, rejected } of directPairs) {
    if (rejected) continue;
    blocked.add(index);
    blocked.add(index + 1);
  }
  const marks = new Map<number, GutterProfile>();
  for (const [index, url] of chapterUrls.entries()) {
    if (blocked.has(index)) continue;
    const gutter = sources.get(url)?.gutter;
    if (gutter) marks.set(index, gutter);
  }
  return confirmGutters(marks);
};

export const commitSpreadAlignment = (state: State) => {
  const { dir } = state.option;
  const check = String(spreadEvidenceVersion()) + dir;
  if (check === lastCandidateCheck) return false;
  lastCandidateCheck = check;

  const fixed = new Set<number>();
  const rejected = new Set<number>();
  for (const match of chapterPairs(dir))
    (match.rejected ? rejected : fixed).add(match.index);

  const scores = new Map(seamScores[dir]);
  for (const index of rejected) scores.delete(index);

  const starts = confidentSpreads(scores, fixed);
  const added: SavedPair[] = [];
  for (const index of starts) {
    const first = chapterUrls[index];
    const second = chapterUrls[index + 1];
    const score = scores.get(index)!;
    const a = sources.get(first)!;
    const b = sources.get(second)!;
    // Other pages with the same strong edge are usually repeated panel borders.
    const rival = chapterUrls
      .slice(Math.max(0, index - 3), index + 5)
      .some((url) => {
        if (url === first || url === second) return false;
        const other = sources.get(url);
        return (
          other &&
          Math.max(spreadScore(a, other, dir), spreadScore(other, b, dir)) >
            score - 0.05
        );
      });
    if (rival) continue;
    added.push({
      index,
      first: chapterSources[index],
      second: chapterSources[index + 1],
      dir,
      rejected: false,
    });
  }
  const data = savedLayout();
  const gutters = { ...data.gutters };
  let changed = added.length > 0;
  for (const [index, side] of recognizedGutters([
    ...chapterPairs(dir),
    ...added,
  ])) {
    const src = chapterSources[index];
    if (gutters[index]?.src === src && gutters[index].side === side) continue;
    gutters[index] = { src, side };
    changed = true;
  }
  if (!changed) return false;
  saveLayout({ ...data, pairs: [...data.pairs, ...added], gutters });
  return true;
};

const sampleEdges = (
  image: HTMLImageElement | ImageBitmap,
  width: number,
  height: number,
): PageEdges | null => {
  if (width < 64 || height < 128 || width / height > 0.88) return null;
  const canvas = document.createElement('canvas');
  canvas.width = 4 + 2 * gutterStripWidth;
  canvas.height = edgeHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const depth = Math.max(1, Math.round(width * 0.0015));
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, edgeHeight);
  ctx.drawImage(image, 0, 0, 2 * depth, height, 0, 0, 2, edgeHeight);
  ctx.drawImage(
    image,
    width - 2 * depth,
    0,
    2 * depth,
    height,
    2,
    0,
    2,
    edgeHeight,
  );
  const { data } = ctx.getImageData(0, 0, 4, edgeHeight);
  const columns = Array.from({ length: 4 }, () => new Uint8Array(edgeHeight));
  for (const [col, column] of columns.entries()) {
    const at = (row: number) => luminanceAt(data, (row * 4 + col) * 4);
    column[0] = at(0);
    column[edgeHeight - 1] = at(edgeHeight - 1);
    for (let row = 1; row < edgeHeight - 1; row += 1) {
      // Suppress fine halftone texture without losing shared panel transitions.
      column[row] = (at(row - 1) + 2 * at(row) + at(row + 1)) >> 2;
    }
  }
  const strip = gutterStripWidth;
  const stripWidth = (width * strip) / gutterSamplesAcrossPage;
  ctx.drawImage(image, 0, 0, stripWidth, height, 4, 0, strip, edgeHeight);
  ctx.drawImage(
    image,
    width - stripWidth,
    0,
    stripWidth,
    height,
    4 + strip,
    0,
    strip,
    edgeHeight,
  );
  const margin = ctx.getImageData(4, 0, 2 * strip, edgeHeight);
  return {
    width,
    height,
    left: { outer: columns[0], inner: columns[1] },
    right: { outer: columns[3], inner: columns[2] },
    gutter: measureGutters(margin.data, edgeHeight),
  };
};

const isReadableOriginal = (
  url: string,
  element: HTMLImageElement,
  img: ComicImg,
) => {
  const src = element.currentSrc || element.src;
  if (img.blobUrl && src === img.blobUrl) return true;
  try {
    const original = new URL(url, document.baseURI);
    if (src !== original.href) return false;
    if (original.protocol !== 'http:' && original.protocol !== 'https:')
      return true;
    return original.origin === location.origin || element.crossOrigin !== null;
  } catch {
    return false;
  }
};

const readEdges = async (
  url: string,
  img: ComicImg,
  { element, onSize, signal }: OriginalObservation & { signal: AbortSignal },
) => {
  let blob = getOriginalBytes(img);
  // Decode a shared original asynchronously rather than having drawImage
  // decode the display image on the reading thread.
  const useBitmap = img.originalLoad === 'alignment' && blob !== undefined;
  if (
    !useBitmap &&
    element?.naturalWidth &&
    isReadableOriginal(url, element, img)
  ) {
    try {
      return sampleEdges(element, element.naturalWidth, element.naturalHeight);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'SecurityError'))
        throw error;
      // CDN images can be visible but unavailable to a regular canvas.
    }
  }
  if (img.width && img.height && img.width / img.height > 0.88) return null;
  // Managed loads provide their own bytes. Browser fallbacks have already
  // attempted that transfer, so only previously native images may need a read.
  if (
    !blob &&
    img.originalLoad !== 'alignment' &&
    img.originalLoad !== 'browser'
  ) {
    blob = await downloadImg(img.blobUrl ?? url, {
      signal,
      timeout: 5000,
      noTip: true,
      retryFetch: false,
    });
  }
  if (!blob?.size || signal.aborted) return null;
  const bitmap = await createImageBitmap(blob);
  try {
    if (signal.aborted || store.imgMap[url] !== img) return null;
    // The renderer may not mount a preloaded Blob until the page enters view.
    if (!img.width || !img.height) onSize?.(bitmap.width, bitmap.height);
    return sampleEdges(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
};

const shown = () => refsVisible && canAutoAlign(store);
let refsVisible = false;

export const isNearAlignmentWindow = (url: string) => {
  const current = activeImgIndex();
  return getImgIndexs(url).some(
    (index) => index >= current - 4 && index <= current + 10,
  );
};

export const wantsAlignmentOriginal = (url: string) =>
  typeof GM_xmlhttpRequest === 'function' &&
  canAutoAlign(store) &&
  !sources.has(url) &&
  isNearAlignmentWindow(url);

const cancelSamples = (keepNearby = false) => {
  for (const url of queued.keys())
    if (!keepNearby || !isNearAlignmentWindow(url)) queued.delete(url);
  for (const [url, controller] of sampling) {
    if (keepNearby && isNearAlignmentWindow(url)) continue;
    sampling.delete(url);
    controller.abort();
  }
};

const samplePage = async (
  url: string,
  { element, onSize }: OriginalObservation,
) => {
  const img = store.imgMap[url];
  if (!img || sources.has(url)) return;
  const controller = new AbortController();
  sampling.set(url, controller);
  try {
    const edges = await readEdges(url, img, {
      element: element ?? getImgEle(url, true),
      onSize,
      signal: controller.signal,
    }).catch(() => null);
    if (controller.signal.aborted || store.imgMap[url] !== img) return;
    sources.set(url, edges);
    if (edges) {
      for (const index of getImgIndexs(url)) {
        scoreSeam(index - 1);
        scoreSeam(index);
      }
      advanceSpreadEvidence((version) => version + 1);
    }
  } finally {
    if (sampling.get(url) === controller) sampling.delete(url);
    scheduleSamples();
  }
};

const scheduleSamples = () => {
  if (
    sampleScheduled ||
    queued.size === 0 ||
    sampling.size >= maxConcurrentSamples
  )
    return;
  sampleScheduled = true;
  requestIdleCallback(() => {
    sampleScheduled = false;
    if (!shown()) {
      cancelSamples();
      return;
    }
    const current = activeImgIndex();
    const closest = (url: string) =>
      Math.min(...getImgIndexs(url).map((index) => Math.abs(index - current)));
    const jobs = [...queued].toSorted(([a], [b]) => closest(a) - closest(b));
    for (const [url, original] of jobs) {
      if (sampling.size >= maxConcurrentSamples) break;
      queued.delete(url);
      if (isNearAlignmentWindow(url)) void samplePage(url, original);
    }
  }, 65);
};

export const observeOriginalPage = (
  url: string,
  { element, onSize }: OriginalObservation = {},
) => {
  if (
    !shown() ||
    sources.has(url) ||
    sampling.has(url) ||
    !isNearAlignmentWindow(url)
  )
    return;
  const pending = queued.get(url);
  queued.set(url, {
    element: element ?? pending?.element,
    onSize: onSize ?? pending?.onSize,
  });
  scheduleSamples();
};

export const watchSpreadAlignment = (isVisible: () => boolean) => {
  createEffectOn(
    [isVisible, activeImgIndex, () => store.imgList, () => canAutoAlign(store)],
    ([visible, current]) => {
      refsVisible = visible;
      if (!shown()) {
        cancelSamples();
        return;
      }
      cancelSamples(true);
      // An already decoded image may have entered the window without a load event.
      for (const url of store.imgList.slice(
        Math.max(0, current - 4),
        current + 11,
      ))
        if (store.imgMap[url]?.loadType === 'loaded') observeOriginalPage(url);
    },
  );
};
