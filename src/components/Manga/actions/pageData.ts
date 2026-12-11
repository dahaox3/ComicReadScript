import { createEffectOn, isEqual, throttle } from 'helper';

import { handleComicData } from '../handleComicData';
import { type State, setState, store } from '../store';
import { type PageList } from '../store/image';
import { activeImgIndex } from './memo/img';
import { isOnePageMode, pageNum } from './memo/options';
import {
  alignedSpreads,
  canAutoAlign,
  commitSpreadAlignment,
  gutterSlots,
  rejectSpread,
  rememberWidePages,
  savedWidePage,
} from './spreadAlignment';

let recognitionPending = false;

/** 重新计算图片排列 */
export const updatePageData = (state: State) => {
  const lastActiveImgIndex =
    state.pageList[state.activePageIndex]?.find((index) => index !== -1) ??
    activeImgIndex();
  recognitionPending = false;

  const autoAlign = canAutoAlign(state);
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
          spreads: autoAlign ? alignedSpreads(state.option.dir) : undefined,
          conservative: autoAlign,
          slots: autoAlign ? gutterSlots(state.option.dir) : undefined,
        },
      );
  if (autoAlign) rememberWidePages(state, newPageList);
  if (isEqual(state.pageList, newPageList)) return;
  state.pageList = newPageList;

  // 在图片排列改变后自动跳转回原先显示图片所在的页数
  if (lastActiveImgIndex !== activeImgIndex()) {
    const newActivePageIndex = state.pageList.findIndex((page) =>
      page.includes(lastActiveImgIndex),
    );
    if (newActivePageIndex !== -1) state.activePageIndex = newActivePageIndex;
  }
};
const updateScrollingLayout = throttle(() => {
  if (!canAutoAlign(store)) setState(updatePageData);
}, 100);

export const updateRecognizedLayout = () => {
  if (canAutoAlign(store)) recognitionPending = true;
  else updateScrollingLayout();
};

export const commitPageData = (state: State) => {
  if (!canAutoAlign(state)) return;
  const matched = commitSpreadAlignment(state);
  if (matched || recognitionPending) updatePageData(state);
};

export const goToSourceImage = (state: State, index: number, apply = true) => {
  if (apply) commitPageData(state);
  const pageIndex = state.pageList.findIndex((page) => page.includes(index));
  if (pageIndex !== -1) state.activePageIndex = pageIndex;
};

/** Go to the same source image even if the target spread changes on this turn. */
export const goToPage = (pageIndex: number) =>
  setState((state) => {
    const index = state.pageList[pageIndex]?.find((i) => i !== -1);
    if (index !== undefined) goToSourceImage(state, index);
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
  ],
  () => setState(updatePageData),
);
