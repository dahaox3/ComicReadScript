import {
  type Component,
  For,
  type JSX,
  Show,
  createEffect,
  createMemo,
  onCleanup,
} from 'solid-js';

import {
  abreastArea,
  chainnerImageUrl,
  getCropMargin,
  getImgEle,
  getImgTip,
  handleImgError,
  handleImgLoaded,
  handleSharedOriginalError,
  imgPageMap,
  isAbreastMode,
  isEnableBg,
} from '../actions';
import classes from '../index.module.css';
import { refs, setState, store } from '../store';
import { type ComicImg as TComicImg, usesOriginalBlob } from '../store/image';

export const ComicImg: Component<TComicImg & { index: number }> = (img) => {
  const showState = () => store.imgShowState[img.index];

  // 让浏览器提前解码防止在火狐和 Safari 上的翻页闪烁
  createEffect(() => {
    // Switching the upscale toggle can replace/revoke the source mid-decode.
    // Real image failures are handled by onError below.
    if (src())
      void getImgEle(img.src)
        ?.decode()
        .catch(() => {});
  });

  const src = () => {
    if (img.loadType === 'wait') return '';
    const shared = usesOriginalBlob(img.originalLoad);
    const processed = chainnerImageUrl(img);
    if (processed && (!shared || (img.width && img.height))) return processed;
    if (img.translationType === 'show') return img.translationUrl;
    if (store.option.imgRecognition.enabled && img.originalLoad !== 'browser') {
      if (
        store.option.upscaleProvider !== 'chainner' &&
        store.option.imgRecognition.upscale &&
        img.upscaleUrl
      )
        return img.upscaleUrl;
      return img.blobUrl;
    }
    if (shared) return img.blobUrl;
    // 有些浏览器不支持显示带有 hash 标识的图片 url
    if (img.src.startsWith('blob:')) return img.src.replace(/#\..+/u, '');
    return img.src;
  };

  /** 并排卷轴模式下图片在各列中的位置 */
  const abreastPosition = createMemo(() =>
    isAbreastMode() ? abreastArea().position[img.index] : undefined,
  );

  /** 并排卷轴模式下需要复制的图片数量 */
  const cloneNum = createMemo(() => {
    const positions = abreastPosition();
    return positions ? positions.length - 1 : 0;
  });

  /** 打开「边缘裁切」后使用的样式 */
  const cropStyle = createMemo(
    (): { imgEle: JSX.CSSProperties; picture: JSX.CSSProperties } | null => {
      // TODO: 等火狐也支持 object-view-box 后就可以简化相关实现了
      // https://bugzilla.mozilla.org/show_bug.cgi?id=1773791

      const crop = getCropMargin(img);
      if (!crop) return null;

      const cw = 1 - crop.left - crop.right;
      const ch = 1 - crop.top - crop.bottom;
      const picture: JSX.CSSProperties = { overflow: 'clip' };

      // 这些模式下 picture 的尺寸依赖普通流内容，img 改成 absolute 后需要显式指定尺寸
      const isDisableZoomNonScroll =
        store.option.disableZoom && !store.option.scrollMode.enabled;
      if (isDisableZoomNonScroll || isAbreastMode()) {
        if (isDisableZoomNonScroll) {
          // 禁止自动放大时按图片所在页的实际宽度等比适配，避免被 CSS max 约束二次钳制
          const pageIndex = imgPageMap()[img.index];
          const page =
            pageIndex === undefined ? undefined : store.pageList[pageIndex];
          const isFullWidth = page?.length === 1;
          const scale =
            Math.min(
              1,
              (store.rootSize.width * (isFullWidth ? 1 : 0.5)) / img.size.width,
              store.rootSize.height / img.size.height,
            ) || 1;
          picture.width = `${img.size.width * scale}px`;
          picture.height = `${img.size.height * scale}px`;
        } else {
          picture.width = `${img.size.width}px`;
          picture.height = `${img.size.height}px`;
        }
      }

      return {
        imgEle: {
          position: 'absolute',
          left: `${(-crop.left / cw) * 100}%`,
          top: `${(-crop.top / ch) * 100}%`,
          width: `${(1 / cw) * 100}%`,
          height: `${(1 / ch) * 100}%`,
          'max-width': 'none',
          'max-height': 'none',
          'object-fit': 'fill',
        },
        picture,
      };
    },
  );

  const styles = createMemo(() => ({
    img: {
      'grid-area': isAbreastMode() ? 'none' : `_${img.index}`,
      'background-color': isEnableBg()
        ? (img.background ?? undefined)
        : undefined,
    },
    imgEle: cropStyle()?.imgEle,
    picture: {
      'aspect-ratio': `${img.size.width} / ${img.size.height}`,
      background: img.progress
        ? `linear-gradient(
              to bottom,
              var(--secondary-bg) ${img.progress}%,
              var(--hover-bg-color,#fff3) ${img.progress}%
            )`
        : undefined,
      ...cropStyle()?.picture,
    },
  }));

  const ComicImgBase: Component<{ cloneIndex?: number }> = (props) => {
    const imgStyle = createMemo(() => {
      // 并排卷轴模式下按图片所在列定位
      const position = abreastPosition()?.[props.cloneIndex ?? 0];
      if (!position) return styles().img;
      return {
        ...styles().img,
        'grid-area': `_${position.column}`,
        transform: `translateY(${position.top}px)`,
      };
    });

    return (
      <div
        class={classes.img}
        style={imgStyle()}
        data-show={showState()}
        data-type={img.type ?? store.defaultImgType}
        data-load-type={img.loadType === 'loaded' ? undefined : img.loadType}
      >
        {/* 因为 img 无法使用 ::after，所以得用 picture 包一下 */}
        <picture style={styles().picture} data-src={img.src}>
          <Show when={src()}>
            <img
              style={styles().imgEle}
              ref={(el) => {
                refs.imgEleMap[img.src] ??= new Set();
                const set = refs.imgEleMap[img.src];
                set.add(el);
                onCleanup(() => {
                  set.delete(el);
                  if (set.size === 0) delete refs.imgEleMap[img.src];
                });
              }}
              src={src()}
              alt={`${img.index}`}
              data-src={img.src}
              onLoad={(e) => {
                // Keep layout and crop calculations in original-image coordinates.
                if (e.currentTarget.src !== chainnerImageUrl(img))
                  handleImgLoaded(img.src, e.currentTarget);
              }}
              onError={(e) => {
                if (e.currentTarget.src === chainnerImageUrl(img)) {
                  setState(
                    'imgMap',
                    img.src,
                    img.translationType === 'show'
                      ? 'chainnerTranslatedUrl'
                      : 'chainnerOriginalUrl',
                    undefined,
                  );
                } else if (!handleSharedOriginalError(img.src, e.currentTarget))
                  handleImgError(img.src, e.currentTarget);
              }}
              draggable="false"
              decoding="async"
            />
          </Show>
          <div class={classes.pageTip}>{getImgTip(img.index)}</div>
        </picture>
      </div>
    );
  };

  return (
    <>
      <ComicImgBase />
      <Show when={cloneNum() > 0}>
        <For each={Array.from({ length: cloneNum() })}>
          {(_, i) => <ComicImgBase cloneIndex={i() + 1} />}
        </For>
      </Show>
    </>
  );
};
