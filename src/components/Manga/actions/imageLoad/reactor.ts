import { createEffectOn, debounce, log, t } from 'helper';
import { downloadImg } from 'request';
import { batch } from 'solid-js';

import { setState, store } from '../../store';
import { usesOriginalBlob } from '../../store/image';
import { getImg, getImgIndexs } from '../helper';
import { handleImgRecognition, isInRenderRange } from '../imageRecognition';
import { updateImgSize } from '../imageSize';
import { imgList } from '../memo';
import { showImgList } from '../renderPage';
import { observeOriginalPage } from '../spreadAlignment';
import { translationAll } from '../translation';
import { updateImgLoadType } from './scheduler';
import { forgetOriginalBytes, loadState, rememberOriginalBytes } from './state';

/** 重新加载错误图片 */
export const reloadImg = (url: string) => {
  if (store.imgMap[url]?.loadType !== 'error') return;
  setState('imgMap', url, 'loadType', 'wait');
  void updateImgLoadType();
};

/** 图片加载失败后定时重新加载 */
const handleTimeReload = (url: string) => {
  const count = loadState.imgErrorMap.get(url) || 0;
  // 最多重试 8 次
  if (count > 8) return;
  loadState.imgErrorMap.set(url, count + 1);
  const time = (2 ** count + Math.random() * 2) * 1000;
  setTimeout(reloadImg, time, url);
};

/** 图片加载完毕的回调 */
export const handleImgLoaded = (url: string, e?: HTMLImageElement) => {
  loadState.imgErrorMap.delete(url);

  const img = store.imgMap[url];
  if (!img) return;
  if (img.translationType === 'show') return;
  if (img.loadType !== 'loaded') {
    setState('imgMap', url, 'loadType', 'loaded');
    loadState.unloadedUrlSet.delete(url);
    loadState.loadingUrlSet.delete(url);
    void updateImgLoadType();
    store.prop.onLoading?.(imgList(), store.imgMap[url]);
  }
  observeOriginalPage(url, {
    element: e,
    onSize:
      !e && img.originalLoad === 'alignment'
        ? (width, height) => updateImgSize(url, width, height)
        : undefined,
  });
  if (!e) return;

  updateImgSize(url, e.naturalWidth, e.naturalHeight);

  if (
    store.option.imgRecognition.enabled &&
    e.src === img.blobUrl &&
    isInRenderRange(url)
  )
    setTimeout(handleImgRecognition, 0, url, e);

  if (store.option.translation.enabled) void translationAll();
};

/** 图片加载出错的回调 */
export const handleImgError = (url: string, e?: HTMLImageElement) => {
  if (e && !e.isConnected) return;
  setState((state) => {
    const img = state.imgMap[url];
    if (!img) return;
    log.error(getImgIndexs(url), t('alert.img_load_failed'), e);
    img.loadType = 'error';
    img.type = undefined;
  });
  loadState.loadingUrlSet.delete(url);
  handleTimeReload(url);
  store.prop.onLoading?.(imgList(), store.imgMap[url]);
  store.prop.onImgError?.(url);
  void updateImgLoadType();
};

// 如果当前显示页面有出错的图片，就重新加载一次
createEffectOn(
  showImgList,
  debounce((list) => {
    if (loadState.imgErrorMap.size === 0) return;
    for (const i of list) reloadImg(getImg(i).src);
  }, 500),
  { defer: true },
);

const loadWithBrowser = (url: string) => {
  const img = store.imgMap[url];
  if (!img || !usesOriginalBlob(img.originalLoad)) return;
  if (img.blobUrl) URL.revokeObjectURL(img.blobUrl);
  forgetOriginalBytes(img);
  loadState.alignmentOriginals.delete(url);
  batch(() => {
    loadState.unloadedUrlSet.add(url);
    loadState.loadingUrlSet.add(url);
    setState('imgMap', url, {
      blobUrl: undefined,
      loadType: 'loading',
      originalLoad: 'browser',
      progress: undefined,
    });
  });
};

export const handleSharedOriginalError = (
  url: string,
  element: HTMLImageElement,
) => {
  const img = store.imgMap[url];
  if (
    !element.isConnected ||
    !img ||
    !usesOriginalBlob(img.originalLoad) ||
    img.blobUrl !== element.src
  )
    return false;
  loadWithBrowser(url);
  return true;
};

const downloadOriginal = async (url: string) => {
  const img = store.imgMap[url];
  const task = { img, controller: new AbortController() };
  const { signal } = task.controller;
  const finish = () => {
    if (loadState.abortMap.get(url) !== task) return false;
    loadState.abortMap.delete(url);
    timeout.clear();
    return store.imgMap[url] === img;
  };
  const failed = () => {
    if (!finish()) return;
    task.controller.abort();
    if (usesOriginalBlob(img.originalLoad)) loadWithBrowser(url);
    else handleImgError(url);
  };
  // Slow transfers may finish as long as they continue making progress.
  const timeout = debounce(failed, 3000);
  signal.addEventListener('abort', timeout.clear, { once: true });
  loadState.abortMap.set(url, task);
  timeout();
  let blob: Blob;
  try {
    blob = await downloadImg(url, {
      signal,
      timeout: 0,
      noTip: true,
      retryFetch: img.originalLoad !== 'alignment',
      onprogress({ loaded, total }) {
        if (loadState.abortMap.get(url) !== task || store.imgMap[url] !== img)
          return;
        if (total > 0)
          setState('imgMap', url, 'progress', (loaded / total) * 100);
        timeout();
      },
    });
    if (!blob?.size || blob.type.startsWith('text/html')) {
      failed();
      return;
    }
  } catch {
    failed();
    return;
  }
  if (!finish()) return;
  const blobUrl = URL.createObjectURL(blob);
  rememberOriginalBytes(img, blobUrl, blob);
  if (img.originalLoad === 'alignment') loadState.alignmentOriginals.add(url);
  batch(() => {
    setState('imgMap', url, { blobUrl, progress: undefined });
    handleImgLoaded(url);
  });
};

createEffectOn(
  () => {
    const recognition = store.option.imgRecognition.enabled;
    const downloads = new Set<string>();
    for (const url of loadState.loadingUrlSet) {
      const img = store.imgMap[url];
      if (
        img &&
        !img.blobUrl &&
        img.originalLoad !== 'browser' &&
        (recognition || usesOriginalBlob(img.originalLoad))
      )
        downloads.add(url);
    }
    return downloads;
  },
  (downloads) => {
    for (const [url, task] of loadState.abortMap) {
      if (downloads.has(url) && store.imgMap[url] === task.img) continue;
      loadState.abortMap.delete(url);
      task.controller.abort();
    }
    for (const url of downloads)
      if (!loadState.abortMap.has(url)) void downloadOriginal(url);
  },
);
