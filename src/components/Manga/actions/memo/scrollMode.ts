import { createRootMemo, createThrottleMemo } from 'helper';

import { store } from '../../store';
import { type ComicImg } from '../../store/image';
import { getImg } from '../helper';
import { imgList } from './img';
import { isDoubleMode, isScrollMode } from './options';

/** 双页卷轴模式下的页面列表（按行分组） */
export const scrollPageList = createRootMemo<([number] | [number, number])[][]>(
  () => {
    if (!isDoubleMode()) return store.pageList.map((page) => [page]);

    const { pageColumns } = store.option.scrollMode;
    if (pageColumns <= 1) return store.pageList.map((page) => [page]);

    const rows: ([number] | [number, number])[][] = [];
    for (let i = 0; i < store.pageList.length; i += pageColumns)
      rows.push(store.pageList.slice(i, i + pageColumns));
    return rows;
  },
);

/** 卷轴模式下每行高度 */
export const pageHeightList = createThrottleMemo(() => {
  if (!isScrollMode()) return [];
  if (!isDoubleMode()) return imgList().map((img) => img.size.height ?? 0);

  const { pageColumns } = store.option.scrollMode;
  const doubleWidth = store.rootSize.width / pageColumns / 2;

  const imgDisplayHeight = ({ width, height }: ComicImg['size']) =>
    width < doubleWidth && store.option.scrollMode.adjustToWidth === 'disable'
      ? height
      : height * (doubleWidth / width);

  return scrollPageList().map((row) =>
    Math.max(
      ...row.flatMap((indexs) =>
        indexs
          .filter((i) => i !== -1)
          .map((i) => imgDisplayHeight(getImg(i).size)),
      ),
    ),
  );
}, 100);

/** 卷轴模式下每页位置 */
const pageOffsets = createRootMemo(() => {
  const tops: number[] = [];
  let ordered = true;
  if (!isScrollMode()) return { tops, ordered };
  const rows = scrollPageList();
  const heights = pageHeightList();
  const spacing = store.option.scrollMode.spacing * 7;

  for (let top = 0, rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx];
    const end = tops.length + row.length;
    while (tops.length < end) tops.push(top);
    const step = heights[rowIdx] + spacing;
    if (!(step >= 0)) ordered = false;
    top += step;
  }
  return { tops, ordered };
});
export const pageTopList = () => pageOffsets().tops;

/** 卷轴模式下漫画流的总高度 */
export const contentHeight = createRootMemo(() => {
  if (!isScrollMode()) return 0;
  return (pageTopList().at(-1) ?? 0) + (pageHeightList().at(-1) ?? 0);
});

/** 获取卷轴模式下指定页的位置 */
export const getPageTop = (index: number) => {
  if (Reflect.has(pageTopList(), index)) return pageTopList()[index];
  if (index < 0) return 0;
  return contentHeight();
};

/** 找到卷轴模式下指定高度上显示的页面 */
export const findTopPage = (top: number, initIndex = 0) => {
  const { tops, ordered } = pageOffsets();
  if (tops.length === 0 || top > contentHeight()) return tops.length - 1;
  // During a layout change the throttled row heights can still be incomplete.
  if (!ordered) {
    for (let i = initIndex; i < tops.length; i++)
      if (tops[i] > top) return Math.max(0, i - 1);
    return tops.length - 1;
  }
  let start = Math.max(0, Math.min(initIndex, tops.length));
  let end = tops.length;
  while (start < end) {
    const mid = Math.floor((start + end) / 2);
    if (tops[mid] > top) end = mid;
    else start = mid + 1;
  }
  // In a multi-column row, equal offsets belong to its last page.
  return Math.max(0, start - 1);
};
