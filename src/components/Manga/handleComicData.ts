import { log } from 'helper';

import { store } from './store';
import { type ComicImg, type FillEffect, type PageList } from './store/image';

// 1. 因为不同汉化组处理情况不同不可能全部适配，所以只能是尽量适配*出现频率更多*的情况
// 2. 因为大部分用户都不会在意正确页序，所以应该尽量少加填充页

type LayoutOptions = {
  switchFill?: boolean;
  inferFill?: boolean;
  spreads?: ReadonlySet<number>;
  conservative?: boolean;
  slots?: ReadonlyMap<number, 0 | 1>;
};

type PageContext = {
  imgList: ComicImg[];
  fillEffect: FillEffect;
  nowFillIndex: number;
  switchFill?: boolean;
  spreads: ReadonlySet<number>;
  slots: ReadonlyMap<number, 0 | 1>;
};

/** 判断图片是否是跨页图 */
const isWideImg = (img: ComicImg) => {
  switch (img.type ?? store.defaultImgType) {
    case 'long':
    case 'wide':
      return true;
    default:
      return false;
  }
};

/** 根据填充页设置双页排列单页图片 */
const arrangeImg = (
  pageList: number[],
  fill: boolean,
  {
    spreads,
    slots,
  }: { spreads: ReadonlySet<number>; slots?: ReadonlyMap<number, 0 | 1> },
): PageList => {
  if (pageList.length === 0) return [];
  const newPageList: PageList = [];
  let waiting = fill ? -1 : undefined;
  for (let position = 0; position < pageList.length; position += 1) {
    const index = pageList[position];
    if (spreads.has(index) && pageList[position + 1] === index + 1) {
      if (waiting !== undefined && waiting !== -1)
        newPageList.push([waiting, -1]);
      newPageList.push([index, index + 1]);
      waiting = undefined;
      position += 1;
    } else {
      const slot = slots?.get(index);
      if (slot === 0) {
        if (waiting !== undefined && waiting !== -1)
          newPageList.push([waiting, -1]);
        waiting = undefined;
      } else if (slot === 1 && waiting === undefined) {
        waiting = -1;
      }
      if (waiting === undefined) waiting = index;
      else {
        newPageList.push([waiting, index]);
        waiting = undefined;
      }
    }
  }
  if (waiting !== undefined && waiting !== -1) newPageList.push([waiting, -1]);

  return newPageList;
};

/** 计算指定图片流中的左右页位置正确的页数 */
const computeAccuracy = (imgList: ComicImg[], pageList: PageList) => {
  let accuracy = 0;
  for (const [a, b] of pageList) {
    if ((imgList[a]?.blankMargin?.left ?? 0) > 0.04) accuracy += 1;
    if (b === undefined) break;
    if ((imgList[b]?.blankMargin?.right ?? 0) > 0.04) accuracy += 1;
  }
  return accuracy;
};

/** 自动切换填充页设置到左右页正确率更高的情况 */
const arrangePage = (
  pageList: number[],
  {
    imgList,
    fillEffect,
    nowFillIndex,
    switchFill,
    spreads,
    slots,
  }: PageContext,
): PageList => {
  const manual = typeof fillEffect[nowFillIndex] === 'number';
  const firstSlot = slots.get(pageList[0]);
  if (!manual && firstSlot !== undefined)
    fillEffect[nowFillIndex] = firstSlot === 1;
  const fill = Boolean(fillEffect[nowFillIndex]);
  const newPageList = arrangeImg(pageList, fill, {
    spreads,
    slots: manual ? undefined : slots,
  });
  if (!switchFill || manual || pageList.some((index) => spreads.has(index)))
    return newPageList;

  const anotherPageList = arrangeImg(pageList, !fill, { spreads });
  const anotherAccuracy = computeAccuracy(imgList, anotherPageList);
  if (anotherAccuracy === 0) return newPageList;
  const nowAccuracy = computeAccuracy(imgList, newPageList);
  if (anotherAccuracy <= nowAccuracy) return newPageList;

  log(`${nowFillIndex} 自动切换页面填充`);
  fillEffect[nowFillIndex] = !fill;
  return anotherPageList;
};

/** 根据图片比例和填充页设置对漫画图片进行排列 */
export const handleComicData = (
  imgList: ComicImg[],
  fillEffect: FillEffect,
  {
    switchFill,
    inferFill = true,
    spreads = new Set<number>(),
    conservative,
    slots = new Map<number, 0 | 1>(),
  }: LayoutOptions = {},
): PageList => {
  const context: PageContext = {
    imgList,
    fillEffect,
    nowFillIndex: -1,
    switchFill: inferFill && switchFill,
    spreads,
    slots,
  };

  const pageList: PageList = [];
  const cacheList: number[] = [];

  for (let i = 0; i < imgList.length; i += 1) {
    const img = imgList[i];

    if (!isWideImg(img)) {
      cacheList.push(i);
      if (Reflect.has(fillEffect, i)) Reflect.deleteProperty(fillEffect, i);
      continue;
    }

    // 在除结尾（可能是汉化组图）外的位置出现了跨页图的话，那张跨页图大概率是页序的「正确答案」
    // 如果这张跨页导致了上面一页缺页，就说明在这之前的填充有误，应该据此调整之前的填充
    if (
      inferFill &&
      typeof fillEffect[context.nowFillIndex] === 'boolean' &&
      i < imgList.length - 2 &&
      !cacheList.some((index) => spreads.has(index) || slots.has(index)) &&
      (!conservative ||
        (img.width !== undefined &&
          img.height !== undefined &&
          img.width / img.height >= 1.15)) &&
      (cacheList.length + (fillEffect[context.nowFillIndex] ? 1 : 0)) % 2 === 1
    ) {
      fillEffect[context.nowFillIndex] = !fillEffect[context.nowFillIndex];
    }

    pageList.push(...arrangePage(cacheList, context), [i]);
    cacheList.length = 0;

    if (fillEffect[i] === undefined) fillEffect[i] = false;
    context.nowFillIndex = i;
  }

  if (cacheList.length > 0) pageList.push(...arrangePage(cacheList, context));

  return pageList;
};
