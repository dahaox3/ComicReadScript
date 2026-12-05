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

const setup = (prioritizeVisible = false) => {
  const pending: {
    request: ImageRequest;
    resolve: (blob: Blob) => void;
    reject: (error: Error) => void;
  }[] = [];
  const process = vi.fn<(request: ImageRequest) => Promise<Blob>>(
    (request) =>
      new Promise<Blob>((resolve, reject) => {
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
    prioritizeVisible,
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
    const state = setup(true);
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

  it('unblocks LAN preloads if the visible page upload fails', async () => {
    const state = setup(true);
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
});
