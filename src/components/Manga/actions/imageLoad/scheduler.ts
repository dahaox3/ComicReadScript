import { clamp, createEffectOn, singleThreaded } from 'helper';

import { setState, store } from '../../store';
import { type ComicImg } from '../../store/image';
import { shouldShareChainnerOriginal } from '../chainner';
import { getImg, getImgEle } from '../helper';
import { updateImgSize } from '../imageSize';
import { imgList, preloadNum } from '../memo';
import { renderImgList } from '../renderPage';
import {
  canAutoAlign,
  isNearAlignmentWindow,
  wantsAlignmentOriginal,
} from '../spreadAlignment';
import { forgetOriginalBytes, loadState, setLoadingUrlSet } from './state';

const selectOriginalLoad = (
  src: string,
  shareWithChainner: boolean,
): ComicImg['originalLoad'] => {
  try {
    const { origin, protocol } = new URL(src, document.baseURI);
    if (protocol !== 'http:' && protocol !== 'https:') return;
    if (shareWithChainner) return 'shared';
    if (origin !== location.origin && wantsAlignmentOriginal(src))
      return 'alignment';
  } catch {}
};

const releaseFarAlignmentOriginals = () => {
  if (
    loadState.alignmentOriginals.size === 0 ||
    store.option.imgRecognition.enabled ||
    store.option.translation.enabled ||
    shouldShareChainnerOriginal()
  )
    return;
  const far = [...loadState.alignmentOriginals].filter(
    (url) => !isNearAlignmentWindow(url) && !getImgEle(url)?.isConnected,
  );
  if (far.length === 0) return;
  setState((state) => {
    for (const url of far) {
      loadState.alignmentOriginals.delete(url);
      const img = state.imgMap[url];
      if (img?.originalLoad !== 'alignment' || !img.blobUrl) continue;
      const { blobUrl } = img;
      forgetOriginalBytes(img);
      img.originalLoad = undefined;
      img.blobUrl = undefined;
      URL.revokeObjectURL(blobUrl);
    }
  });
};

/** 获取指定页数下的头/尾图片 */
const getPageImg = (pageNum: number, imgType: 'start' | 'end') => {
  const page = store.pageList[pageNum].filter((i) => i !== -1);
  if (page.length === 1) return page[0];
  return imgType === 'start' ? Math.min(...page) : Math.max(...page);
};

/** 规划当前要加载的图片 */
const planLoadBatch = () => {
  /** 当前批次中需要改成 loading 的图片 */
  const loadImgList = new Set<string>();
  /** 当前加载范围内还没有 src 的图片索引 */
  const waitUrlImgs = new Set<number>();

  /** 加载指定图片。返回是否已加载完成 */
  const loadImg = (index: number) => {
    const img = getImg(index);
    if (!img.src) {
      waitUrlImgs.add(index);
      return true;
    }
    if (img.loadType === 'loaded' || img.loadType === 'error') return true;
    loadImgList.add(img.src);
    return false;
  };

  /**
   * 以当前显示页为基准，预加载附近指定页数的图片，并取消其他预加载的图片
   * @param target 加载目标页
   * @param loadNum 加载图片数量
   * @returns 返回指定范围内是否还有未加载的图片
   */
  const loadRangeImg = (target = 0, loadNum = 2) => {
    let start = getPageImg(store.showRange[0], 'start');
    let end = getPageImg(store.showRange[1], 'end');

    if (target !== 0) {
      if (target < 0) {
        end = start + target;
        start -= 1;
      } else {
        start = end + 1;
        end += target;
      }

      start = clamp(0, start, store.imgList.length - 1);
      end = clamp(0, end, store.imgList.length - 1);
    }

    /** 是否还有未加载的图片 */
    let hasUnloadedImg = false;

    let index = start;
    const condition = start <= end ? () => index <= end : () => index >= end;
    const step = start <= end ? 1 : -1;

    while (condition()) {
      if (!loadImg(index)) hasUnloadedImg = true;
      if (loadImgList.size >= loadNum) return index !== end || hasUnloadedImg;
      index += step;
    }

    return hasUnloadedImg;
  };

  if (store.imgList.length > 0) {
    const { back, front } = preloadNum();
    // A cold double-page layout needs several originals to confirm the gutter.
    const forwardLimit = canAutoAlign(store) ? 4 : 2;
    // oxlint-disable-next-line no-unused-expressions
    loadRangeImg() || // 优先加载当前显示的图片
      loadRangeImg(back, forwardLimit) || // 再加载后面几页
      loadRangeImg(-front) || // 再加载前面几页
      !store.option.alwaysLoadAllImg || // 根据设置决定是否要继续加载其余图片
      loadRangeImg(Infinity, 5) || // 加载当前页后面的图片
      loadRangeImg(Number.NEGATIVE_INFINITY, 5); // 加载当前页前面的图片
  }

  return { loadImgList, waitUrlImgs };
};

/** 根据当前显示范围重新计算并修改图片加载状态 */
export const updateImgLoadType = singleThreaded(() => {
  releaseFarAlignmentOriginals();
  if (
    store.showRange[0] < 0 ||
    (loadState.unloadedUrlSet.size === 0 && loadState.waitUrlImgNum === 0)
  )
    return;

  const { loadImgList, waitUrlImgs } = planLoadBatch();

  store.prop.onWaitUrlImgs?.(waitUrlImgs, imgList());

  const shareWithChainner =
    !store.option.imgRecognition.enabled && shouldShareChainnerOriginal();
  setState((state) => {
    for (const url of new Set([...loadState.loadingUrlSet, ...loadImgList])) {
      const img = state.imgMap[url];
      if (!img) continue;

      if (loadImgList.has(url)) {
        if (img.loadType !== 'loading') {
          img.loadType = 'loading';
          if (img.originalLoad !== 'browser')
            img.originalLoad =
              !img.blobUrl && !state.option.imgRecognition.enabled
                ? selectOriginalLoad(url, shareWithChainner)
                : undefined;
          if (!store.option.imgRecognition.enabled && img.width === undefined)
            setTimeout(checkImgSize, 0, img.src);
        }
      } else if (img.loadType === 'loading') img.loadType = 'wait';
    }
  });

  setLoadingUrlSet(loadImgList);
});

createEffectOn(
  [
    preloadNum,
    () => store.showRange,
    renderImgList,
    () => store.imgMap,
    () => store.option.alwaysLoadAllImg,
  ],
  updateImgLoadType,
);

/** 加载期间尽快获取图片尺寸 */
export const checkImgSize = (url: string) => {
  const imgDom = getImgEle(url);
  if (!imgDom) return;

  const timeoutId = setInterval(() => {
    if (!imgDom?.isConnected || store.option.imgRecognition.enabled)
      return clearInterval(timeoutId);

    const img = store.imgMap[url];
    if (!img || img.loadType !== 'loading') return clearInterval(timeoutId);

    if (imgDom.naturalWidth && imgDom.naturalHeight) {
      updateImgSize(url, imgDom.naturalWidth, imgDom.naturalHeight);
      return clearInterval(timeoutId);
    }
  }, 200);
};
