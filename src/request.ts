import { toast } from 'components/Toast';
import { exposeToGlobal, log, sleep, t } from 'helper';

export type RequestDetails<T> = Partial<Tampermonkey.Request<T>> & {
  errorText?: string;
  noTip?: boolean;
  noCheckCode?: boolean;
  retryFetch?: boolean;
  onload?: (response: Response<T>) => void;
};

export type Response<T = any> = {
  readonly responseText: string;
  readonly response: T;
  readonly status: number;
  readonly statusText: string;
};

export type ErrorResponse = {
  readonly error: string;
} & Response;

// 将 xmlHttpRequest 包装为 Promise
const xmlHttpRequest = <T = any>(
  details: Tampermonkey.Request<T>,
): Promise<Tampermonkey.Response<T>> =>
  new Promise((resolve, reject) => {
    const { signal, ...gmDetails } = details;
    let abort: { abort: () => void } | undefined;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortListener);
    };
    const cancel = (error: DOMException) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Some userscript managers never call onabort/ontimeout. Settle locally
      // before aborting so a stalled request cannot leave the reader waiting.
      reject(error instanceof Error ? error : new Error(String(error)));
      abort?.abort();
    };
    const abortListener = () =>
      cancel(new DOMException('Request aborted', 'AbortError'));
    const timer =
      details.timeout === 0
        ? undefined
        : setTimeout(
            () => cancel(new DOMException('Request timed out', 'TimeoutError')),
            details.timeout ?? 10_000,
          );
    const handleError = (error?: Tampermonkey.ErrorResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      details.onerror?.(error);
      log.error('GM_xmlhttpRequest Error', error);
      reject(new Error(error?.responseText || 'GM_xmlhttpRequest Error'));
    };
    try {
      // AbortSignal belongs to our wrapper, not the privileged GM transport.
      abort = GM_xmlhttpRequest<T>({
        ...gmDetails,
        onload(res) {
          if (settled) return;
          settled = true;
          cleanup();
          details.onload?.call(res, res);
          resolve(res);
        },
        onerror: handleError,
        ontimeout: handleError,
        onabort: handleError,
      });
      if (signal?.aborted) abortListener();
      else if (!settled)
        signal?.addEventListener('abort', abortListener, { once: true });
    } catch (error) {
      settled = true;
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });

/** 通过流读取 blob，并回报下载进度 */
const readBlobWithProgress = async (
  res: Awaited<ReturnType<typeof fetch>>,
  onprogress: RequestDetails<any>['onprogress'],
) => {
  const total = Number(res.headers.get('Content-Length')) || 0;
  const reader = res.body?.getReader();
  if (!reader) return new Blob();

  const chunks: BlobPart[] = [];
  let loaded = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      (onprogress as any)({
        loaded,
        total,
        done: loaded,
        position: loaded,
        lengthComputable: total > 0,
        totalSize: total,
      });
    }
  } finally {
    reader.releaseLock();
  }

  return new Blob(chunks, { type: res.headers.get('Content-Type') ?? '' });
};

const requestSignal = ({
  timeout,
  signal,
}: Pick<RequestDetails<unknown>, 'timeout' | 'signal'>) => {
  if (timeout === 0) return signal;
  const deadline = AbortSignal.timeout(timeout ?? 10_000);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
};

/** 发起请求 */
// oxlint-disable-next-line max-params
export const request = async <T = any>(
  url: string,
  details: RequestDetails<T> = {},
  retryNum = 0,
  errorNum = 0,
): Promise<Response<T>> => {
  const headers = { Referer: location.href };
  const errorText = `${
    details?.errorText ?? t('alert.comic_load_error')
  }\nurl: ${url}`;

  details.fetch ??= url.startsWith('/') || url.startsWith(location.origin);

  try {
    // 虽然 GM_xmlhttpRequest 有 fetch 选项，但在 stay 上不太稳定
    // 为了支持 ios 端只能自己实现一下了
    if (details.fetch || typeof GM_xmlhttpRequest === 'undefined') {
      const res = await fetch(url, {
        method: 'GET',
        headers,
        body: details.data,
        ...details,
        signal: requestSignal(details),
      });
      if (!details.noCheckCode && res.status !== 200) {
        log.error(errorText, res);
        throw new Error(errorText);
      }

      let response = null as T;
      switch (details.responseType) {
        case 'arraybuffer':
          response = (await res.arrayBuffer()) as T;
          break;
        case 'blob':
          response = (
            details.onprogress && res.body
              ? await readBlobWithProgress(res, details.onprogress)
              : await res.blob()
          ) as T;
          break;
        case 'json':
          response = (await res.json()) as T;
          break;
      }

      const _res: Response<T> = {
        status: res.status,
        statusText: res.statusText,
        response,
        responseText: response ? '' : await res.text(),
      };
      details.onload?.call(_res, _res);
      return _res;
    }

    let targetUrl = url;
    // https://github.com/hymbz/ComicReadScript/issues/195
    // 在某些情况下 Tampermonkey 无法正确处理相对协议的 url
    // 实际 finalUrl 会变成 `///xxx.xxx` 莫名多了一个斜杠
    // 然而在修改代码发出正确的请求后，就再也无法复现了
    // 不过以防万一还是在这里手动处理下
    if (url.startsWith('//')) targetUrl = `${location.protocol}${url}`;
    // stay 没法处理相对路径，也得转换一下
    else if (url.startsWith('/')) targetUrl = `${location.origin}${url}`;

    const res = await xmlHttpRequest<T>({
      method: 'GET',
      url: targetUrl,
      headers,
      timeout: 1000 * 10,
      ...details,
    });
    if (!details.noCheckCode && res.status !== 200) {
      log.error(errorText, res);
      throw new Error(errorText);
    }

    // stay 好像没有正确处理 json，只能再单独判断处理一下
    if (
      details.responseType === 'json' &&
      res.responseText &&
      (typeof res.response !== 'object' ||
        Object.keys((res.response as object) ?? {}).length === 0)
    ) {
      try {
        Reflect.set(res, 'response', JSON.parse(res.responseText));
      } catch {}
    }

    return res;
  } catch (error) {
    if (details.signal?.aborted) throw error;
    if (details && details.retryFetch && retryNum === 0) {
      console.warn('retryFetch', url);
      details.fetch = !details.fetch;
      return request(url, details, retryNum + 1, errorNum);
    }
    if (errorNum >= retryNum) {
      (details.noTip ? log.error : toast.error)(
        `${errorText}\nerror: ${(error as Error).message}`,
      );
      throw new Error(`${errorText}\n${(error as Error).message}`, {
        cause: error,
      });
    }

    log.error(errorText, error);
    await sleep(1000);
    return request(url, details, retryNum, errorNum + 1);
  }
};

if (isDevMode) exposeToGlobal({ request });

/** 轮流向多个 api 发起请求 */
export const eachApi = async <T = any>(
  url: string,
  baseUrlList: string[],
  details?: RequestDetails<T>,
) => {
  for (const baseUrl of baseUrlList) {
    try {
      return await request<T>(`${baseUrl}${url}`, { ...details, noTip: true });
    } catch {}
  }

  const errorText = details?.errorText ?? t('alert.comic_load_error');
  if (!details?.noTip) toast.error(errorText);
  log.error('所有 api 请求均失败', url, baseUrlList, details);
  throw new Error(errorText);
};

export const downloadImgHeaders: {
  Accept: string;
  'User-Agent': string;
  Referer: string;
  Authorization?: string;
} = {
  Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
  'User-Agent': navigator.userAgent,
  Referer: location.href,
};
export const downloadImg = async (
  url: string,
  details?: RequestDetails<Blob>,
  retryNum = 0,
) => {
  if (url.startsWith('blob:')) {
    const res = await request<Blob>(url, {
      ...details,
      fetch: true,
      responseType: 'blob',
    });
    return res.response;
  }

  const res = await request<Blob>(
    url,
    {
      responseType: 'blob',
      errorText: t('translation.tip.download_img_failed'),
      headers: downloadImgHeaders,
      retryFetch: true,
      ...details,
    },
    retryNum,
  );

  return res.response;
};
