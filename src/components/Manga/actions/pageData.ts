import { createEffectOn, isEqual } from 'helper';
import { createSignal } from 'solid-js';

import { handleComicData } from '../handleComicData';
import { type State, setState, store } from '../store';
import { type PageList } from '../store/image';
import { isOnePageMode, pageNum } from './memo/options';
import {
  alignedSpreads,
  canAutoAlign,
  commitSpreadAlignment,
  gutterSlots,
  rejectSpread,
  rememberWidePages,
  savedWidePage,
  spreadEvidenceVersion,
} from './spreadAlignment';

const [needsResizeLayout, setNeedsResizeLayout] = createSignal(false);

/** 重新计算图片排列 */
export const updatePageData = (state: State) => {
  const lastActiveImgIndex =
    state.pageList[state.activePageIndex]?.find((index) => index !== -1) ?? 0;
  setNeedsResizeLayout(false);

  const autoAlign = canAutoAlign(state);
  const inferFill = state.option.autoSpreadAlignment;
  if (!inferFill) {
    // Keep manual values (0 or 1) while removing inferred fills.
    for (const key of Object.keys(state.fillEffect).map(Number))
      if (typeof state.fillEffect[key] === 'boolean')
        state.fillEffect[key] =
          key === -1 && state.option.firstPageFill && state.imgList.length > 3;
  }
  const newPageList: PageList = isOnePageMode()
    ? state.imgList.map((_, i) => [i])
    : handleComicData(
        state.imgList.map((url, index) => {
          const img = state.imgMap[url];
          const known =
            autoAlign && img.type === undefined && savedWidePage(index);
          if (!known) return img;
          return {
            ...img,
            width: known.width,
            height: known.height,
            type: 'wide',
          };
        }),
        state.fillEffect,
        {
          switchFill: !autoAlign && state.option.imgRecognition.pageFill,
          inferFill,
          spreads: autoAlign ? alignedSpreads(state.option.dir) : undefined,
          conservative: autoAlign,
          slots: autoAlign ? gutterSlots(state.option.dir) : undefined,
        },
      );
  if (autoAlign) rememberWidePages(state, newPageList);
  if (isEqual(state.pageList, newPageList)) return;
  state.pageList = newPageList;

  // 在图片排列改变后自动跳转回原先显示图片所在的页数
  goToSourceImage(state, lastActiveImgIndex);
};

export const updateRecognizedLayout = () => setNeedsResizeLayout(true);

createEffectOn(
  [
    spreadEvidenceVersion,
    needsResizeLayout,
    () => canAutoAlign(store),
    () => store.option.dir,
    () => store.isTurnAnimating || store.isDragMode,
  ],
  ([, needsResize, autoAlign, , inMotion]) => {
    if (inMotion || (!needsResize && !autoAlign)) return;
    setState((state) => {
      const matched = autoAlign && commitSpreadAlignment(state);
      if (matched || needsResize) updatePageData(state);
    });
  },
);

export const goToSourceImage = (state: State, index: number) => {
  const pageIndex = state.pageList.findIndex((page) => page.includes(index));
  if (pageIndex !== -1) state.activePageIndex = pageIndex;
};

export const goToPage = (pageIndex: number) =>
  setState((state) => {
    if (state.pageList[pageIndex]) state.activePageIndex = pageIndex;
  });

export const isCurrentSplitSpread = () => {
  const [first, second] = store.pageList[store.activePageIndex] ?? [];
  return (
    first !== undefined &&
    second === first + 1 &&
    canAutoAlign(store) &&
    alignedSpreads(store.option.dir).has(first)
  );
};

export const undoSplitSpread = () =>
  setState((state) => {
    if (!isCurrentSplitSpread()) return;
    const [start] = state.pageList[state.activePageIndex];
    if (rejectSpread(start, state.option.dir)) updatePageData(state);
  });

/**
 * 将处理图片的相关变量恢复到初始状态
 *
 * 必须按照以下顺序调用
 * 1. 修改 imgList
 * 2. resetImgState
 * 3. updatePageData
 */
export const resetImgState = (state: State) => {
  if (state.imgList.length === 0) {
    state.fillEffect = { '-1': state.option.firstPageFill };
    return;
  }

  // 如果用户没有手动修改过首页填充，才将其恢复初始
  if (typeof state.fillEffect['-1'] === 'boolean')
    state.fillEffect['-1'] =
      state.option.firstPageFill && state.imgList.length > 3;
};

createEffectOn(
  [
    pageNum,
    isOnePageMode,
    () => store.option.dir,
    () => store.option.scrollMode.enabled,
    () => store.option.autoSpreadAlignment,
  ],
  () => setState(updatePageData),
);
