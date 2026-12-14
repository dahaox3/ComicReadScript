import { toast } from 'components/Toast';
import { createEffectOn, log, t } from 'helper';
import { createSignal } from 'solid-js';

import { setState, store } from '../../store';
import { type ComicImg } from '../../store/image';
import { getOriginalBytes } from '../imageLoad/state';
import { activePage } from '../memo';
import {
  BridgeClient,
  BridgeHttpError,
  isColabRelay,
  isLocalBridge,
} from './client';
import { clearChainnerProgress } from './progress';
import {
  type ReadingInput,
  ReadingQueue,
  type ReadingTarget,
  readingWindow,
} from './queue';

export const [chainnerReaderVisible, setChainnerReaderVisible] =
  createSignal(false);
export const canUseChainner = () =>
  !store.isMobile || typeof GM_xmlhttpRequest === 'function';
const chainnerEnabled = () =>
  canUseChainner() &&
  store.option.imgRecognition.upscale &&
  store.option.upscaleProvider === 'chainner';

export const isChainnerUpscale = () =>
  chainnerReaderVisible() && chainnerEnabled();

export const shouldShareChainnerOriginal = () =>
  chainnerEnabled() && isLocalBridge(store.option.chainner.serverUrl);

const variant = (img: ComicImg) =>
  img.translationType === 'show' && img.translationUrl
    ? img.translationUrl
    : 'original';

export const chainnerImageUrl = (img: ComicImg) => {
  if (!isChainnerUpscale()) return;
  const version = variant(img);
  if (version === 'original') return img.chainnerOriginalUrl;
  return img.chainnerTranslatedSource === version
    ? img.chainnerTranslatedUrl
    : undefined;
};

let client: BridgeClient | undefined;
let queue: ReadingQueue | undefined;
let fingerprint = '';
let completionVersion = '';
let configuration = '';
let generation = 0;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let reconnect: ReturnType<typeof setTimeout> | undefined;
let targets: ReadingTarget[] = [];
let retainUrls = new Set<string>();
let nearbySources = new Map<string, ReadingInput>();
let waitingVisible = false;
const syncQueue = () =>
  queue?.reconcile(targets, retainUrls, { nearbySources, waitingVisible });
const [retryVersion, setRetryVersion] = createSignal(0);
export const [chainnerConnection, setChainnerConnection] = createSignal('');

const updateImage = (target: ReadingTarget, url?: string) => {
  if (!store.imgMap[target.url]) return;
  if (target.key.endsWith('\0original'))
    setState('imgMap', target.url, {
      chainnerOriginalUrl: url,
      ...(url ? { chainnerOriginalDone: true } : {}),
      ...(url ? {} : { chainnerMessage: undefined }),
    });
  else if (
    url ||
    store.imgMap[target.url].chainnerTranslatedSource === target.source
  )
    setState('imgMap', target.url, {
      chainnerTranslatedUrl: url,
      chainnerTranslatedSource: url ? target.source : undefined,
      ...(url ? { chainnerTranslatedDoneSource: target.source } : {}),
      ...(url ? {} : { chainnerMessage: undefined }),
    });
};

const makeQueue = (processor: BridgeClient) =>
  new ReadingQueue({
    processor,
    preloadLimit: processor.remote ? 1 : 2,
    onResult: updateImage,
    onState: (target, state) => {
      if (store.imgMap[target.url])
        setState('imgMap', target.url, {
          chainnerMessage:
            state === 'cancelled' ? undefined : t(`chainner.${state}`),
          chainnerProgress:
            state === 'cancelled'
              ? undefined
              : {
                  source: target.source,
                  state: state === 'ready' ? 'ready' : 'loading',
                },
        });
    },
    onError: (target, error) => {
      log.error('chaiNNer image request failed', error);
      if (store.imgMap[target.url])
        setState('imgMap', target.url, {
          chainnerMessage: `${t('chainner.failed')}: ${(error as Error).message}`,
          chainnerProgress: { source: target.source, state: 'error' },
        });
    },
  });

const stop = () => {
  generation += 1;
  if (heartbeat) clearInterval(heartbeat);
  if (reconnect) clearTimeout(reconnect);
  heartbeat = undefined;
  reconnect = undefined;
  queue?.dispose();
  setState((state) => {
    for (const img of Object.values(state.imgMap)) {
      img.chainnerMessage = undefined;
      img.chainnerProgress = undefined;
    }
  });
  queue = undefined;
  client = undefined;
  fingerprint = '';
};

const syncCompletionVersion = (processor: BridgeClient, next: string) => {
  const version = JSON.stringify([processor.baseUrl, next]);
  if (completionVersion === version) return;
  setState((state) => {
    for (const img of Object.values(state.imgMap)) clearChainnerProgress(img);
  });
  completionVersion = version;
};

window.addEventListener('pagehide', () => {
  configuration = '';
  stop();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) retryChainner();
});

const retryRemoteConnection = (key: string, error: unknown) => {
  if (
    !isColabRelay(store.option.chainner.serverUrl) ||
    !(error instanceof BridgeHttpError) ||
    ![429, 503].includes(error.status)
  )
    return;
  reconnect = setTimeout(() => {
    if (configuration === key && isChainnerUpscale()) void start(key);
  }, 10_000);
};

const start = async (key: string) => {
  stop();
  const current = generation;
  setChainnerConnection(t('chainner.connecting'));
  try {
    const processor = new BridgeClient(store.option.chainner);
    const status = await processor.status();
    if (current !== generation || configuration !== key) return;
    client = processor;
    ({ fingerprint } = status);
    syncCompletionVersion(processor, fingerprint);
    queue = makeQueue(processor);
    syncQueue();
    setChainnerConnection(t('chainner.connected'));
    let checking = false;
    heartbeat = setInterval(
      () => {
        if (checking) return;
        checking = true;
        void processor
          .status()
          .then((next) => {
            if (current !== generation) return;
            if (next.fingerprint !== fingerprint) {
              ({ fingerprint } = next);
              syncCompletionVersion(processor, fingerprint);
              queue?.dispose();
              queue = makeQueue(processor);
              syncQueue();
            }
            return setChainnerConnection(
              t(next.paused ? 'chainner.paused' : 'chainner.connected'),
            );
          })
          .catch((error: unknown) => {
            if (current !== generation) return;
            stop();
            setChainnerConnection(
              `${t('chainner.failed')}: ${(error as Error).message}`,
            );
            retryRemoteConnection(key, error);
          })
          .finally(() => {
            checking = false;
          });
      },
      processor.remote ? 20_000 : 5000,
    );
  } catch (error) {
    if (current === generation) {
      setChainnerConnection(
        `${t('chainner.failed')}: ${(error as Error).message}`,
      );
      retryRemoteConnection(key, error);
    }
  }
};

export const retryChainner = () => setRetryVersion((value) => value + 1);

export const testChainner = async () => {
  try {
    await new BridgeClient(store.option.chainner).status();
    toast.success(t('chainner.connected'));
    retryChainner();
  } catch (error) {
    toast.error(`${t('chainner.failed')}: ${(error as Error).message}`);
  }
};

export const clearChainnerCache = async () => {
  try {
    const processor = client ?? new BridgeClient(store.option.chainner);
    stop();
    // Cancellation reaches the server before this request; an active GPU job
    // may still finish, in which case the user can retry clearing after it ends.
    await processor.clearCache();
    completionVersion = '';
    toast.success(t('chainner.cache_cleared'));
  } catch (error) {
    toast.error(`${t('chainner.failed')}: ${(error as Error).message}`);
  } finally {
    retryChainner();
  }
};

createEffectOn(
  () => {
    if (!isChainnerUpscale()) return;
    const config = store.option.chainner;
    const remote = isColabRelay(config.serverUrl);
    const chapter = remote ? window.location.href : '';
    const pageCount = store.imgList.length;
    const key = JSON.stringify([
      config.serverUrl,
      config.token,
      chapter,
      retryVersion(),
    ]);
    const visible = store.option.scrollMode.enabled
      ? [
          ...new Set(
            store.pageList
              .slice(store.showRange[0], store.showRange[1] + 1)
              .flat(),
          ),
        ].filter((index) => index >= 0)
      : activePage();
    const current = new Set(
      visible.filter((index) => index >= 0 && index < pageCount),
    );
    if (current.size === 0 && pageCount > 0) current.add(0);
    const indexes = readingWindow([...current], pageCount, config.preload);
    const lastVisible = Math.max(-1, ...current);
    const inputFor = (index: number, url: string, img: ComicImg) => {
      const source = variant(img);
      const original = source === 'original';
      return {
        original,
        key: `${url}\0${source}`,
        source: original ? url : source,
        downloadSource: !remote && original ? img.blobUrl : undefined,
        chapterPage: remote
          ? { chapter, page: index + 1, pageCount }
          : undefined,
      };
    };
    // Retain only completed neighbours. Looking both ways also covers a
    // forward turn after backtracking when preloading is disabled.
    const nearby = new Map<string, ReadingInput>();
    if (current.size > 0) {
      const first = Math.min(...current);
      const last = Math.max(...indexes);
      for (const i of [first - 1, last + 1, first - 2, last + 2]) {
        if (i < 0 || i >= pageCount) continue;
        const url = store.imgList[i];
        const img = store.imgMap[url];
        if (!img) continue;
        const { key: inputKey, original, ...input } = inputFor(i, url, img);
        if (!remote || original) nearby.set(inputKey, input);
      }
    }
    const retained = new Set<string>();
    const readingTargets: ReadingTarget[] = [];
    let loadingVisible = false;
    for (const index of indexes) {
      const url = store.imgList[index];
      const img = store.imgMap[url];
      if (!img) continue;
      retained.add(url);
      const { original, ...input } = inputFor(index, url, img);
      if (
        !remote &&
        current.has(index) &&
        img.src &&
        (img.loadType === 'loading' || img.loadType === 'wait')
      )
        loadingVisible = true;
      if (
        remote
          ? !original
          : img.loadType !== 'loaded' || img.translationType === 'wait'
      )
        continue;
      readingTargets.push({
        ...input,
        url,
        priority: current.has(index) ? 0 : index - lastVisible,
        sourceBlob: !remote && original ? getOriginalBytes(img) : undefined,
      });
    }
    return { key, nearby, retained, readingTargets, loadingVisible };
  },
  (reading) => {
    if (!reading?.retained.size) {
      if (configuration) {
        configuration = '';
        targets = [];
        waitingVisible = false;
        retainUrls.clear();
        nearbySources.clear();
        stop();
        setChainnerConnection('');
      }
      return;
    }
    const { key } = reading;
    retainUrls = reading.retained;
    nearbySources = reading.nearby;
    targets = reading.readingTargets;
    waitingVisible = reading.loadingVisible;
    if (configuration === key) {
      syncQueue();
    } else {
      configuration = key;
      void start(key);
    }
  },
);
