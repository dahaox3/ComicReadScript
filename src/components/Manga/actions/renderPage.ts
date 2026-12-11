import {
  clamp,
  createEffectOn,
  createRootMemo,
  inRange,
  throttle,
} from 'helper';
import { reconcile, unwrap } from 'solid-js/store';

import { type State, setState, store } from '../store';
import {
  abreastArea,
  abreastShowColumn,
  activeImgIndex,
  findTopPage,
  imgList,
  scrollLength,
  scrollTop,
} from './memo';

/** 获取并排卷轴模式下指定列的指定图片 */
const getAbreastColumnImg = (column: number, img: number) => {
  const { columns } = abreastArea();
  return columns[clamp(0, column, columns.length - 1)]?.at(img) ?? 0;
};

const setRanges = (
  state: State,
  showRange: State['showRange'],
  renderRange: State['renderRange'],
) => {
  if (
    state.showRange[0] !== showRange[0] ||
    state.showRange[1] !== showRange[1]
  )
    state.showRange = showRange;
  if (
    state.renderRange[0] !== renderRange[0] ||
    state.renderRange[1] !== renderRange[1]
  )
    state.renderRange = renderRange;
};

/** 计算显示页面 */
export const updateShowRange = (state: State) => {
  if (scrollLength() === 0) {
    setRanges(state, [0, 0], [0, 0]);
  } else if (!state.option.scrollMode.enabled) {
    // 翻页模式
    setRanges(
      state,
      [state.activePageIndex, state.activePageIndex],
      [
        clamp(0, state.activePageIndex - 1, state.pageList.length - 1),
        clamp(0, state.activePageIndex + 1, state.pageList.length - 1),
      ],
    );
  } else if (state.option.scrollMode.abreastMode) {
    // 并排卷轴模式
    const { start, end } = abreastShowColumn();

    setRanges(
      state,
      [getAbreastColumnImg(start, 0), getAbreastColumnImg(end, -1)],
      [getAbreastColumnImg(start - 2, 0), getAbreastColumnImg(end + 2, -1)],
    );
  } else {
    // 普通卷轴模式
    const top = scrollTop();
    const bottom = scrollTop() + state.rootSize.height;
    const renderTop = top - state.rootSize.height;
    const rednerBottom = bottom + state.rootSize.height;

    const renderTopImg = findTopPage(renderTop);
    const topImg = findTopPage(top, renderTopImg);
    const bottomImg = findTopPage(bottom, topImg);
    const renderBottomImg = findTopPage(rednerBottom, bottomImg);

    setRanges(state, [topImg, bottomImg], [renderTopImg, renderBottomImg]);
  }
};

const updateRangeOnScroll = throttle(() => setState(updateShowRange));

createEffectOn(
  [
    scrollLength,
    () => store.option.scrollMode.enabled,
    () => store.activePageIndex,
    () => store.option.scrollMode.abreastMode,
    () => store.rootSize,
    abreastShowColumn,
    scrollTop,
  ],
  ([, scrollMode]) => {
    if (scrollMode) updateRangeOnScroll();
    else setState(updateShowRange);
  },
);

/** 获取指定范围内页面所包含的图片 */
const getRangeImgList = (range: [number, number]) => {
  let list: Set<number>;
  if (range[0] === range[1]) list = new Set(store.pageList[range[0]]);
  else {
    list = new Set<number>();
    for (const [a, b] of store.pageList.slice(range[0], range[1] + 1)) {
      list.add(a);
      if (b !== undefined) list.add(b);
    }
  }
  list.delete(-1);
  return list;
};

export const renderImgList = createRootMemo(() =>
  getRangeImgList(store.renderRange),
);

export const showImgList = createRootMemo(() =>
  getRangeImgList(store.showRange),
);

/** 更新每张图片在 store 中的显示状态 */
createEffectOn(
  () => {
    const newState: Record<number, 0 | 1 | ''> = {};
    for (let [i] = store.renderRange; i <= store.renderRange[1]; i++) {
      const page = store.pageList[i];
      if (!page) continue;
      const [a, b] = page;

      if (b === undefined) newState[a] = '';
      else {
        newState[a] = 0;
        newState[b] = 1;
      }
    }

    return newState;
  },
  (newState) => setState('imgShowState', reconcile(newState)),
);

// 卷轴模式下，将当前显示的第一页作为当前页
createEffectOn(
  [() => store.showRange, () => store.option.scrollMode.enabled],
  ([[firstPage], isScrollMode]) =>
    isScrollMode && setState('activePageIndex', firstPage ?? 0),
);

// 图片发生变化时触发回调
createEffectOn(
  showImgList,
  (showImgs) => {
    if (showImgs.size === 0) return;
    store.prop.onShowImgsChange?.({
      showImgs,
      imgList: imgList(),
      showRange: [...store.showRange],
      pageList: store.pageList,
      activeImgIndex: activeImgIndex(),
      fillEffect: unwrap(store.fillEffect),
    });
  },
  { defer: true },
);

/** 将页面移回原位 */
export const resetPage = (state: State, animation = false) => {
  updateShowRange(state);
  state.page.offset.x.pct = 0;
  state.page.offset.y.pct = 0;

  if (state.option.scrollMode.enabled) {
    state.page.anima = '';
    return;
  }

  let i = -1;
  if (
    inRange(state.renderRange[0], state.activePageIndex, state.renderRange[1])
  )
    i = state.activePageIndex - state.renderRange[0];
  if (store.page.vertical) state.page.offset.y.pct = i === -1 ? 0 : -i;
  else state.page.offset.x.pct = i === -1 ? 0 : i;

  state.page.anima = animation ? 'page' : '';
};
