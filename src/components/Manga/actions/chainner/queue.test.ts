// oxlint-disable vitest/prefer-called-times -- conflicts with prefer-called-once
import { describe, expect, it, vi } from 'vitest';

import {
  type ImageRequest,
  ReadingQueue,
  type ReadingTarget,
  readingWindow,
} from './queue';

const target = (
  url: string,
  source = 'original',
  priority = 0,
): ReadingTarget => ({
  url,
  key: `${url}\0${source}`,
  source: source === 'original' ? url : source,
  priority,
});

const setup = (preloadLimit = 2, sending = true) => {
  const pending: {
    request: ImageRequest;
    resolve: (blob: Blob) => void;
    reject: (error: Error) => void;
  }[] = [];
  const process = vi.fn<(request: ImageRequest) => Promise<Blob>>(
    (request) =>
      new Promise<Blob>((resolve, reject) => {
        if (sending) request.onSending?.();
        pending.push({ request, resolve, reject });
      }),
  );
  const cancel = vi
    .fn<(id: string) => Promise<void>>()
    .mockResolvedValue(undefined);
  const reprioritize = vi
    .fn<(id: string, priority: number) => Promise<void>>()
    .mockResolvedValue(undefined);
  const onResult = vi.fn<(target: ReadingTarget, url?: string) => void>();
  const onError = vi.fn<(target: ReadingTarget, error: unknown) => void>();
  const onState = vi.fn<(target: ReadingTarget, state: string) => void>();
  let counter = 0;
  const objectUrls = {
    create: vi.fn<(blob: Blob) => string>(() => `blob:result-${++counter}`),
    revoke: vi.fn<(url: string) => void>(),
  };
  const queue = new ReadingQueue({
    processor: { process, cancel, reprioritize },
    preloadLimit,
    onResult,
    onState,
    onError,
    objectUrls,
  });
  return {
    queue,
    process,
    cancel,
    reprioritize,
    pending,
    onResult,
    onError,
    onState,
    objectUrls,
  };
};

describe('chaiNNer reading window', () => {
  it('includes both visible images and two following images', () => {
    expect(readingWindow([2, 3], 20, 2)).toStrictEqual([2, 3, 4, 5]);
    expect(readingWindow([-1, 19], 20, 2)).toStrictEqual([19]);
    expect(readingWindow([], 0, 2)).toStrictEqual([]);
    expect(readingWindow([], 3, 2)).toStrictEqual([0, 1, 2]);
  });

  it('submits visible LAN pages before starting up to two preloads', async () => {
    const state = setup();
    const pages = [
      target('visible-left'),
      target('visible-right'),
      target('next', 'original', 1),
      target('later', 'original', 2),
      target('last', 'original', 3),
    ];
    state.queue.reconcile(pages, new Set(pages.map((page) => page.url)));
    const started = () => state.pending.map(({ request }) => request.source);
    expect(started()).toStrictEqual(['visible-left', 'visible-right']);
    state.pending[0].request.onSubmitted?.(0);
    expect(started()).toStrictEqual(['visible-left', 'visible-right']);
    state.pending[1].request.onSubmitted?.(0);
    expect(started()).toStrictEqual([
      'visible-left',
      'visible-right',
      'next',
      'later',
    ]);
    state.pending[2].resolve(new Blob());
    await vi.waitFor(() =>
      expect(started()).toStrictEqual(pages.map((page) => page.url)),
    );
    state.queue.dispose();
  });

  it('holds new preloads until slower visible originals have been submitted', () => {
    const state = setup();
    const visible = target('visible');
    const next = target('next', 'original', 1);
    const retained = new Set(['visible', 'next']);
    state.queue.reconcile([next], retained, { waitingVisible: true });
    expect(state.pending).toHaveLength(0);
    state.queue.reconcile([visible, next], retained, { waitingVisible: true });
    expect(state.pending[0].request.source).toBe('visible');
    state.pending[0].request.onSubmitted?.(0);
    expect(state.pending).toHaveLength(1);
    state.queue.reconcile([visible, next], retained);
    expect(state.pending[1].request.source).toBe('next');
    state.queue.dispose();
  });

  it('keeps the visible priority for repeated URLs and avoids duplicate updates', async () => {
    const state = setup();
    const pages = [target('page'), target('page', 'original', 2)];
    const retained = new Set(['page']);
    state.queue.reconcile(pages, retained);
    expect(state.pending).toHaveLength(1);
    const [{ request, resolve }] = state.pending;
    expect(request.priority).toBe(0);
    request.onState('queued');
    request.onState('processing');
    request.onState('processing');
    expect(state.onState).toHaveBeenCalledTimes(2);
    resolve(new Blob());
    await vi.waitFor(() => expect(state.onResult).toHaveBeenCalledOnce());
    state.queue.reconcile(pages, retained);
    state.queue.reconcile(pages, retained);
    expect(state.onResult).toHaveBeenCalledOnce();
    state.queue.dispose();
  });

  it('does not present a completed result for replacement bytes at the same URL', async () => {
    const state = setup();
    const page = { ...target('page'), sourceBlob: new Blob(['old']) };
    const retained = new Set(['page']);
    state.queue.reconcile([page], retained);
    state.pending[0].resolve(new Blob(['original']));
    await vi.waitFor(() => expect(state.onResult).toHaveBeenCalledOnce());
    state.queue.reconcile(
      [{ ...page, sourceBlob: new Blob(['new']) }],
      retained,
    );
    expect(state.objectUrls.revoke).toHaveBeenCalledOnce();
    expect(state.pending).toHaveLength(2);
    state.queue.dispose();
  });

  it('unblocks LAN preloads if the visible page upload fails', async () => {
    const state = setup();
    state.queue.reconcile(
      [target('visible'), target('next', 'original', 1)],
      new Set(['visible', 'next']),
    );
    expect(state.process).toHaveBeenCalledOnce();
    state.pending[0].reject(new Error('Cannot load visible image'));
    await vi.waitFor(() => expect(state.process).toHaveBeenCalledTimes(2));
    expect(state.pending[1].request.source).toBe('next');
    state.queue.dispose();
  });

  it('does not duplicate work and promotes a prefetched page', () => {
    const state = setup();
    state.queue.reconcile([target('page', 'original', 4)], new Set(['page']));
    const [{ request }] = state.pending;
    const atUpload = request.priority;
    state.queue.reconcile([target('page')], new Set(['page']));
    expect(request.priority).toBe(0);
    expect(state.reprioritize).not.toHaveBeenCalled();
    request.onSubmitted?.(atUpload);
    expect(state.process).toHaveBeenCalledOnce();
    expect(state.reprioritize).toHaveBeenCalledWith(
      state.pending[0].request.id,
      0,
    );
    state.queue.dispose();
  });

  it('gives Colab one preload slot and waits for visible promotion', async () => {
    const state = setup(1);
    const pages = [
      target('visible'),
      target('next', 'original', 1),
      target('later', 'original', 2),
    ];
    const started = () => state.pending.map(({ request }) => request.source);
    state.queue.reconcile(pages, new Set(pages.map((page) => page.url)));
    expect(started()).toStrictEqual(['visible']);
    state.pending[0].request.onSubmitted?.(0);
    expect(started()).toStrictEqual(['visible', 'next']);
    state.pending[1].request.onSubmitted?.(1);
    let acknowledge!: () => void;
    state.reprioritize.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          acknowledge = resolve;
        }),
    );
    state.queue.reconcile(
      [target('next'), target('later', 'original', 1)],
      new Set(['next', 'later']),
    );
    expect(started()).toStrictEqual(['visible', 'next']);
    expect(state.reprioritize).toHaveBeenCalledExactlyOnceWith(
      state.pending[1].request.id,
      0,
    );
    acknowledge();
    await vi.waitFor(() =>
      expect(started()).toStrictEqual(['visible', 'next', 'later']),
    );
    state.queue.dispose();
  });

  it('only cleans up a departed page when a submission was attempted', async () => {
    const state = setup(1, false);
    state.queue.reconcile([target('downloading')], new Set(['downloading']));
    state.queue.reconcile([target('sending')], new Set(['sending']));
    expect(state.cancel).not.toHaveBeenCalled();
    state.pending[1].request.onSending?.();
    state.queue.reconcile([target('current')], new Set(['current']));
    for (const job of state.pending) job.resolve(new Blob());
    await vi.waitFor(() => expect(state.onResult).toHaveBeenCalledOnce());
    expect(state.cancel).toHaveBeenCalledExactlyOnceWith(
      state.pending[1].request.id,
    );
    state.queue.dispose();
  });

  it('reads an available original Blob without changing the page identity', async () => {
    const state = setup();
    const page = target('https://example/page');
    state.queue.reconcile(
      [{ ...page, downloadSource: 'blob:original' }],
      new Set([page.url]),
    );
    expect(state.pending[0].request.source).toBe('blob:original');
    state.pending[0].resolve(new Blob());
    await vi.waitFor(() => expect(state.onResult).toHaveBeenCalledOnce());
    state.queue.reconcile([page], new Set([page.url]));
    expect(state.process).toHaveBeenCalledOnce();
    state.queue.dispose();
  });

  it('ignores late results even after returning to the same page', async () => {
    const state = setup();
    state.queue.reconcile([target('old')], new Set(['old']));
    state.queue.reconcile([target('new')], new Set(['new']));
    expect(state.pending[0].request.signal.aborted).toBe(true);
    expect(state.onState).toHaveBeenCalledWith(target('old'), 'cancelled');
    state.queue.reconcile([target('old')], new Set(['old']));
    state.pending[0].resolve(new Blob(['stale']));
    state.pending[1].resolve(new Blob(['also stale']));
    state.pending[2].resolve(new Blob(['current']));
    await vi.waitFor(() =>
      expect(state.objectUrls.create).toHaveBeenCalledOnce(),
    );
    expect(state.onResult).toHaveBeenCalledWith(target('old'), 'blob:result-1');
    state.queue.dispose();
  });

  it('keeps original and translated results separate, and releases URLs on exit', async () => {
    const state = setup();
    state.queue.reconcile([target('page')], new Set(['page']));
    state.pending[0].resolve(new Blob(['original']));
    await vi.waitFor(() =>
      expect(state.objectUrls.create).toHaveBeenCalledOnce(),
    );
    state.queue.reconcile(
      [target('page', 'blob:translated')],
      new Set(['page']),
    );
    expect(state.pending[1].request.source).toBe('blob:translated');
    state.pending[1].resolve(new Blob(['translated']));
    await vi.waitFor(() =>
      expect(state.objectUrls.create).toHaveBeenCalledTimes(2),
    );
    state.queue.reconcile([target('page')], new Set(['page']));
    expect(state.process).toHaveBeenCalledTimes(2);
    expect(state.onResult).toHaveBeenLastCalledWith(
      target('page'),
      'blob:result-1',
    );
    state.queue.dispose();
    expect(state.objectUrls.revoke).toHaveBeenCalledTimes(2);
  });

  it('leaves errors for explicit retry and cancels subscriptions', async () => {
    const state = setup();
    state.queue.reconcile([target('page')], new Set(['page']));
    state.pending[0].reject(new Error('GPU unavailable'));
    await vi.waitFor(() => expect(state.onError).toHaveBeenCalledOnce());
    state.queue.reconcile([target('page')], new Set(['page']));
    expect(state.process).toHaveBeenCalledOnce();
    expect(state.cancel).toHaveBeenCalledWith(state.pending[0].request.id);
    state.queue.dispose();
  });

  it('reuses recent results on backtracking and evicts changed inputs', async () => {
    const state = setup();
    const page = { ...target('page'), downloadSource: 'blob:one' };
    const previous = { nearbySources: new Map([[page.key, page]]) };
    state.queue.reconcile([page], new Set([page.url]));
    state.pending[0].resolve(new Blob(['original result']));
    await vi.waitFor(() =>
      expect(state.objectUrls.create).toHaveBeenCalledOnce(),
    );
    state.queue.reconcile([], new Set(), previous);
    state.queue.reconcile([page], new Set([page.url]));
    expect(state.process).toHaveBeenCalledOnce();
    expect(state.objectUrls.revoke).not.toHaveBeenCalled();
    state.queue.reconcile([], new Set(), previous);
    state.queue.reconcile(
      [{ ...page, downloadSource: 'blob:two' }],
      new Set([page.url]),
    );
    expect(state.objectUrls.revoke).toHaveBeenCalledWith('blob:result-1');
    expect(state.pending[1].request.source).toBe('blob:two');
    state.queue.dispose();
  });

  it('reuses an adjacent Colab result only for the same chapter page', async () => {
    const state = setup(1);
    const page = {
      ...target('https://example.com/image'),
      chapterPage: {
        chapter: 'https://example.com/chapter',
        page: 2,
        pageCount: 8,
      },
    };
    const previous = { nearbySources: new Map([[page.key, page]]) };
    const urls = new Set([page.url]);
    state.queue.reconcile([page], urls);
    state.pending[0].resolve(new Blob(['remote result']));
    await vi.waitFor(() => expect(state.onResult).toHaveBeenCalledOnce());
    state.queue.reconcile([], new Set(), previous);
    state.queue.reconcile([page], urls);
    expect(state.process).toHaveBeenCalledOnce();
    expect(state.onResult).toHaveBeenLastCalledWith(page, 'blob:result-1');
    state.queue.reconcile([], new Set(), previous);
    const moved = { ...page, chapterPage: { ...page.chapterPage, page: 3 } };
    state.queue.reconcile([moved], urls);
    expect(state.objectUrls.revoke).toHaveBeenCalledExactlyOnceWith(
      'blob:result-1',
    );
    expect(state.pending[1].request.chapterPage).toStrictEqual(
      moved.chapterPage,
    );
    state.queue.dispose();
  });

  it('bounds offscreen result bytes and releases them on exit', async () => {
    const state = setup();
    const pages = [target('one'), target('two')];
    state.queue.reconcile(pages, new Set(['one', 'two']));
    for (const { resolve } of state.pending) {
      const blob = new Blob();
      Object.defineProperty(blob, 'size', { value: 20 * 1024 * 1024 });
      resolve(blob);
    }
    await vi.waitFor(() =>
      expect(state.objectUrls.create).toHaveBeenCalledTimes(2),
    );
    state.queue.reconcile([], new Set(), {
      nearbySources: new Map(pages.toReversed().map((p) => [p.key, p])),
    });
    expect(state.objectUrls.revoke).toHaveBeenCalledExactlyOnceWith(
      'blob:result-1',
    );
    state.queue.dispose();
    expect(state.objectUrls.revoke).toHaveBeenCalledTimes(2);
  });

  it('keeps at most two completed neighbours in either direction', async () => {
    const state = setup();
    const pages = ['before', 'after', 'further'].map((url) => target(url));
    state.queue.reconcile(pages, new Set(pages.map((page) => page.url)));
    for (const job of state.pending) job.resolve(new Blob(['result']));
    await vi.waitFor(() =>
      expect(state.objectUrls.create).toHaveBeenCalledTimes(3),
    );
    state.queue.reconcile([], new Set(), {
      nearbySources: new Map(pages.map((page) => [page.key, page])),
    });
    expect(state.objectUrls.revoke).toHaveBeenCalledExactlyOnceWith(
      'blob:result-3',
    );
    state.queue.reconcile([pages[1]], new Set([pages[1].url]));
    expect(state.onResult).toHaveBeenLastCalledWith(pages[1], 'blob:result-2');
    expect(state.process).toHaveBeenCalledTimes(3);
    state.queue.dispose();
  });

  it('cancels the URL request if a page supplies a different input Blob', () => {
    const state = setup();
    const page = target('page');
    const urls = new Set([page.url]);
    state.queue.reconcile([page], urls);
    state.queue.reconcile(
      [{ ...page, downloadSource: 'blob:replacement' }],
      urls,
    );
    expect(state.pending[0].request.signal.aborted).toBe(true);
    expect(state.pending[1].request.source).toBe('blob:replacement');
    state.queue.dispose();
  });
});
