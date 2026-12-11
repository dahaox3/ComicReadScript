import { ReactiveSet } from 'helper';
import { batch } from 'solid-js';
import { unwrap } from 'solid-js/store';

import { type State } from '../../store';
import { type ComicImg } from '../../store/image';

const originalBytes = new WeakMap<ComicImg, { url: string; blob: Blob }>();

export const rememberOriginalBytes = (
  img: ComicImg,
  url: string,
  blob: Blob,
) => {
  originalBytes.set(unwrap(img), { url, blob });
};

export const getOriginalBytes = (img: ComicImg) => {
  const original = originalBytes.get(unwrap(img));
  return original?.url === img.blobUrl ? original?.blob : undefined;
};

export const forgetOriginalBytes = (img: ComicImg) => {
  originalBytes.delete(unwrap(img));
};

/** 图片加载管理器的持久状态 */
export const loadState = {
  /** 图片上次加载出错的时间，用于退避重试 */
  imgErrorMap: new Map<string, number>(),

  /** 尚未加载完成（包含出错）且有 src 的图片 url 集合 */
  unloadedUrlSet: new Set<string>(),

  /** 当前没有 src 的图片数量 */
  waitUrlImgNum: 0,

  /** 当前 loadType === 'loading' 的图片 url 集合 */
  loadingUrlSet: new ReactiveSet<string>(),

  /** 正在下载到 Blob 的原图 */
  abortMap: new Map<string, { img: ComicImg; controller: AbortController }>(),

  /** URLs whose original Blob is owned only by the layout reader. */
  alignmentOriginals: new Set<string>(),
};

export const setLoadingUrlSet = (urls: ReadonlySet<string>) => {
  const current = loadState.loadingUrlSet;
  if (current.size === urls.size && [...urls].every((url) => current.has(url)))
    return;
  batch(() => {
    current.clear();
    for (const url of urls) current.add(url);
  });
};

/** 在 `store.imgList` 或 `store.imgMap` 被修改后，进行完整的状态更新 */
export const syncImgLoadState = (state: State) => {
  loadState.unloadedUrlSet.clear();
  for (const url of loadState.alignmentOriginals)
    if (!state.imgMap[url]) loadState.alignmentOriginals.delete(url);
  let waitNum = 0;
  const nextLoading = new Set<string>();

  for (const url of state.imgList) {
    const img = state.imgMap[url];
    if (!img) continue;

    if (img.src) {
      if (img.loadType !== 'loaded') loadState.unloadedUrlSet.add(url);
    } else waitNum += 1;

    if (img.loadType === 'loading') nextLoading.add(url);
  }

  loadState.waitUrlImgNum = waitNum;
  setLoadingUrlSet(nextLoading);
};
