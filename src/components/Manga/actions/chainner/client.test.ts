// oxlint-disable vitest/prefer-called-times -- conflicts with prefer-called-once
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BridgeClient } from './client';

const transport = vi.hoisted(() => ({
  request:
    vi.fn<
      (
        url: string,
        details: Record<string, unknown>,
      ) => Promise<{ status: number; response: unknown; responseText: string }>
    >(),
  downloadImg: vi.fn<() => Promise<Blob>>(),
}));
vi.mock(
  import('request'),
  () => transport as unknown as typeof import('request'),
);

const config = {
  serverUrl: 'http://127.0.0.1:5004',
  token: 'test-access-token-0123456789',
};
const response = (status: number, body: unknown) => ({
  status,
  response: body,
  responseText: '',
});

describe('chaiNNer client', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    transport.request.mockReset();
    transport.downloadImg.mockReset().mockResolvedValue(new Blob(['source']));
  });
  afterEach(() => vi.useRealTimers());

  it('rejects remote addresses and incomplete connection settings', () => {
    expect(
      () => new BridgeClient({ ...config, serverUrl: 'https://example.com' }),
    ).toThrow('local HTTP address');
    expect(() => new BridgeClient({ ...config, token: '' })).toThrow('token');
    expect(
      () =>
        new BridgeClient({ ...config, serverUrl: 'http://192.168.test:5004' }),
    ).toThrow('local HTTP address');
    expect(
      () =>
        new BridgeClient({ ...config, serverUrl: 'http://172.32.0.1:5004' }),
    ).toThrow('local HTTP address');
  });

  it('uses privileged LAN requests without sending the saved local token', async () => {
    const serverUrl = 'http://192.168.1.12:5004';
    transport.request.mockResolvedValue(
      response(200, { protocol: 1, fingerprint: 'same-workflow' }),
    );
    await new BridgeClient({ serverUrl, token: '' }).status();
    await new BridgeClient({ ...config, serverUrl }).status();
    for (const [url, options] of transport.request.mock.calls) {
      expect(url).toBe(`${serverUrl}/v1/status`);
      expect(options).toMatchObject({
        anonymous: true,
        fetch: false,
        headers: {},
      });
      expect(options.headers).not.toHaveProperty('Authorization');
    }
  });

  it.each([config.serverUrl, 'http://192.168.1.12:5004'])(
    'waits for state changes at %s without a polling timer',
    async (serverUrl) => {
      const client = new BridgeClient({ ...config, serverUrl });
      const blob = new Blob(['result'], { type: 'image/png' });
      transport.request
        .mockResolvedValueOnce(
          response(200, {
            protocol: 1,
            fingerprint: 'work',
            binary_upload: true,
            wait_for_state: true,
          }),
        )
        .mockResolvedValueOnce(response(200, { state: 'queued' }))
        .mockResolvedValueOnce(response(200, { state: 'processing' }))
        .mockResolvedValueOnce(response(200, { state: 'ready' }))
        .mockResolvedValueOnce(response(200, blob));
      await client.status();
      const onSubmitted = vi.fn<(priority: number) => void>();
      await expect(
        client.process({
          source: 'blob:page',
          id: 'page',
          priority: 0,
          signal: new AbortController().signal,
          onSubmitted,
          onState: vi.fn<(state: string) => void>(),
        }),
      ).resolves.toBe(blob);
      expect(onSubmitted).toHaveBeenCalledWith(0);
      expect(
        transport.request.mock.calls.map(([url]) => url.replace(serverUrl, '')),
      ).toStrictEqual([
        '/v1/status',
        '/v1/jobs?request_id=page&priority=0',
        '/v1/jobs/page?wait_while=queued',
        '/v1/jobs/page?wait_while=processing',
        '/v1/jobs/page/result',
      ]);
    },
  );

  it('uploads the exact original Blob supplied by the reader without a download', async () => {
    const client = new BridgeClient(config);
    const sourceBlob = new Blob(['encoded original'], { type: 'image/png' });
    const result = new Blob(['encoded result'], { type: 'image/png' });
    transport.request
      .mockResolvedValueOnce(
        response(200, {
          protocol: 1,
          fingerprint: 'work',
          binary_upload: true,
        }),
      )
      .mockResolvedValueOnce(response(200, { state: 'ready' }))
      .mockResolvedValueOnce(response(200, result));
    await client.status();
    await expect(
      client.process({
        source: 'blob:displayed-original',
        sourceBlob,
        id: 'page',
        priority: 0,
        signal: new AbortController().signal,
        onState: vi.fn<(state: string) => void>(),
      }),
    ).resolves.toBe(result);
    expect(transport.downloadImg).not.toHaveBeenCalled();
    expect(transport.request.mock.calls[1][1].data).toBe(sourceBlob);
  });

  it.each([config.serverUrl, 'http://192.168.1.12:5004'])(
    'reads an offscreen result without uploading or subscribing again at %s',
    async (serverUrl) => {
      const client = new BridgeClient({ ...config, serverUrl });
      const sourceBlob = new Blob(['first']);
      const result = new Blob(['upscaled'], { type: 'image/png' });
      const cache_ticket = 'c'.repeat(32);
      const input = {
        source: 'blob:first',
        sourceBlob,
        id: 'first',
        priority: 0,
        signal: new AbortController().signal,
        onState: vi.fn<(state: string) => void>(),
        onSending: vi.fn<() => void>(),
      };
      transport.request
        .mockResolvedValueOnce(
          response(200, { protocol: 1, fingerprint: 'a', binary_upload: true }),
        )
        .mockResolvedValueOnce(response(200, { state: 'ready', cache_ticket }))
        .mockResolvedValueOnce(response(200, result))
        .mockResolvedValueOnce(response(200, result));
      await client.status();
      await expect(client.process(input)).resolves.toBe(result);
      await expect(client.process({ ...input, id: 'again' })).resolves.toBe(
        result,
      );
      expect(input.onSending).toHaveBeenCalledOnce();
      expect(transport.request).toHaveBeenCalledTimes(4);
      expect(transport.request.mock.calls[3][0]).toBe(
        `${serverUrl}/v1/cache/${cache_ticket}`,
      );
      expect(transport.request.mock.calls[3][1].data).toBeUndefined();
      expect(transport.downloadImg).not.toHaveBeenCalled();

      // The same URL with new bytes must not reuse the old result.
      const replacement = new Blob(['second']);
      transport.request
        .mockResolvedValueOnce(response(200, { state: 'ready' }))
        .mockResolvedValueOnce(response(200, result));
      await client.process({
        ...input,
        id: 'changed',
        sourceBlob: replacement,
      });
      expect(transport.request.mock.calls[4][1].data).toBe(replacement);
    },
  );

  it('reuploads after ticket eviction and forgets tickets on a workflow change', async () => {
    const client = new BridgeClient(config);
    const sourceBlob = new Blob(['encoded original']);
    const result = new Blob(['image'], { type: 'image/png' });
    const cache_ticket = 'a'.repeat(32);
    const input = {
      source: 'blob:test',
      sourceBlob,
      priority: 0,
      signal: new AbortController().signal,
      onState: vi.fn<(state: string) => void>(),
    };
    const status = (fingerprint: string) =>
      response(200, { protocol: 1, fingerprint, binary_upload: true });
    const ready = response(200, { state: 'ready', cache_ticket });
    transport.request
      .mockResolvedValueOnce(status('a'))
      .mockResolvedValueOnce(ready)
      .mockResolvedValueOnce(response(200, result))
      .mockResolvedValueOnce(status('a'))
      .mockResolvedValueOnce(response(404, new Blob(['evicted'])))
      .mockResolvedValueOnce(ready)
      .mockResolvedValueOnce(response(200, result))
      .mockResolvedValueOnce(status('b'))
      .mockResolvedValueOnce(ready)
      .mockResolvedValueOnce(response(200, result));
    for (const id of ['first', 'second', 'third']) {
      await client.status();
      await expect(client.process({ ...input, id })).resolves.toBe(result);
    }
    expect(transport.request.mock.calls[4][0]).toContain('/cache/');
    for (const i of [1, 5, 8])
      expect(transport.request.mock.calls[i][1].data).toBe(sourceBlob);
    expect(transport.downloadImg).not.toHaveBeenCalled();
  });

  it('retries busy cache reads without uploads and stops when the page leaves', async () => {
    const client = new BridgeClient(config);
    const sourceBlob = new Blob(['original']);
    const result = new Blob(['upscaled'], { type: 'image/png' });
    const controller = new AbortController();
    const input = {
      source: 'blob:page',
      sourceBlob,
      priority: 0,
      signal: controller.signal,
      onState: vi.fn<(state: string) => void>(),
      onSending: vi.fn<() => void>(),
    };
    transport.request
      .mockResolvedValueOnce(
        response(200, { state: 'ready', cache_ticket: 'd'.repeat(32) }),
      )
      .mockResolvedValueOnce(response(200, result))
      .mockResolvedValueOnce(response(503, {}))
      .mockResolvedValueOnce(response(200, result))
      .mockResolvedValueOnce(response(429, {}));
    await client.process({ ...input, id: 'first' });
    const retry = client.process({ ...input, id: 'retry' });
    await vi.advanceTimersByTimeAsync(300);
    await expect(retry).resolves.toBe(result);
    const cancelled = client.process({ ...input, id: 'cancel' });
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(input.onSending).toHaveBeenCalledOnce();
    expect(transport.request).toHaveBeenCalledTimes(5);
    expect(transport.downloadImg).not.toHaveBeenCalled();
  });

  it('sends only chapter metadata to a Colab relay and receives the processed page', async () => {
    const serverUrl = 'https://script.google.com/macros/s/fake-deployment/exec';
    const token = 'test-mobile-token-0123456789-abcdef';
    const client = new BridgeClient({ serverUrl, token });
    const chapterPage = {
      chapter: 'https://manga.example/series/chapter',
      page: 2,
      pageCount: 20,
    };
    transport.request
      .mockResolvedValueOnce(
        response(200, {
          status: 200,
          data: {
            protocol: 1,
            chapter_requests: true,
            inline_result: true,
            fingerprint: 'work',
          },
        }),
      )
      .mockResolvedValueOnce(
        response(200, { status: 200, data: { state: 'queued' } }),
      )
      .mockResolvedValueOnce(
        response(200, {
          status: 200,
          data: { state: 'ready', image: 'cGFnZQ==', mime: 'image/webp' },
        }),
      );
    await client.status();
    const pending = client.process({
      source: 'blob:must-not-upload',
      chapterPage,
      id: 'page-2',
      priority: 0,
      signal: new AbortController().signal,
      onState: vi.fn<(state: string) => void>(),
    });
    await vi.advanceTimersByTimeAsync(1250);
    const result = await pending;
    expect(result.type).toBe('image/webp');
    await expect(result.text()).resolves.toBe('page');
    expect(transport.downloadImg).not.toHaveBeenCalled();
    const requests = transport.request.mock.calls.map(([url, options]) => {
      expect(url).toBe(serverUrl);
      expect(options.headers).not.toHaveProperty('Authorization');
      return JSON.parse(options.data as string) as object;
    });
    expect(requests).toStrictEqual([
      { action: 'status', token },
      { action: 'submit', token, id: 'page-2', priority: 0, ...chapterPage },
      { action: 'poll', token, id: 'page-2' },
    ]);
  });

  it('does not enqueue a remote preload that disappears during a fast page turn', async () => {
    const client = new BridgeClient({
      serverUrl: 'https://script.google.com/macros/s/fake-deployment/exec',
      token: 'test-mobile-token-0123456789-abcdef',
    });
    const controller = new AbortController();
    const pending = client.process({
      source: 'blob:must-not-upload',
      chapterPage: {
        chapter: 'https://manga.example/chapter',
        page: 3,
        pageCount: 20,
      },
      id: 'page-3',
      priority: 3,
      signal: controller.signal,
      onState: vi.fn<(state: string) => void>(),
    });
    controller.abort();
    await expect(pending).rejects.toThrow('Aborted');
    expect(transport.request).not.toHaveBeenCalled();
    expect(transport.downloadImg).not.toHaveBeenCalled();
  });

  it('counts relay round-trip time toward the next poll interval', async () => {
    const client = new BridgeClient({
      serverUrl: 'https://script.google.com/macros/s/fake-deployment/exec',
      token: 'test-mobile-token-0123456789-abcdef',
    });
    transport.request
      .mockResolvedValueOnce(
        response(200, {
          status: 200,
          data: {
            protocol: 1,
            chapter_requests: true,
            inline_result: true,
            fingerprint: 'work',
          },
        }),
      )
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 500);
        });
        return response(200, { status: 200, data: { state: 'queued' } });
      })
      .mockResolvedValueOnce(
        response(200, {
          status: 200,
          data: { state: 'ready', image: 'b2s=', mime: 'image/webp' },
        }),
      );
    await client.status();
    const pending = client.process({
      source: 'https://example.com/image',
      chapterPage: {
        chapter: 'https://example.com/chapter',
        page: 1,
        pageCount: 5,
      },
      id: 'page-1',
      priority: 0,
      signal: new AbortController().signal,
      onState: vi.fn<(state: string) => void>(),
    });
    await vi.advanceTimersByTimeAsync(849);
    expect(transport.request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2);
    expect(transport.request).toHaveBeenCalledTimes(3);
    await expect((await pending).text()).resolves.toBe('ok');
  });

  it('retries queue backpressure without re-downloading or changing request identity', async () => {
    const client = new BridgeClient(config);
    const blob = new Blob(['result'], { type: 'image/png' });
    transport.request
      .mockResolvedValueOnce(response(429, { error: 'Queue full' }))
      .mockResolvedValueOnce(
        response(200, { id: 'request', state: 'ready', cached: false }),
      )
      .mockResolvedValueOnce(response(200, blob));
    const states: string[] = [];
    const result = client.process({
      source: 'https://images.invalid/page.png',
      id: 'request',
      priority: 0,
      signal: new AbortController().signal,
      onState: (state) => states.push(state),
    });
    await vi.advanceTimersByTimeAsync(350);
    await expect(result).resolves.toBe(blob);
    expect(transport.downloadImg).toHaveBeenCalledOnce();
    const first = transport.request.mock.calls[0][1].data as FormData;
    const retry = transport.request.mock.calls[1][1].data as FormData;
    expect(first.get('request_id')).toBe(retry.get('request_id'));
    expect(first.get('image')).toBeInstanceOf(Blob);
    expect(states).toStrictEqual([
      'downloading',
      'uploading',
      'queued',
      'uploading',
      'receiving',
    ]);
  });

  it('sends the original bytes and latest priority to a capable service', async () => {
    const client = new BridgeClient(config);
    const original = new Blob(['original'], { type: 'image/png' });
    transport.request
      .mockResolvedValueOnce(
        response(200, {
          protocol: 1,
          fingerprint: 'work',
          binary_upload: true,
        }),
      )
      .mockResolvedValueOnce(response(200, { state: 'ready' }))
      .mockResolvedValueOnce(response(200, original));
    await client.status();
    let priority = 8;
    transport.downloadImg.mockImplementationOnce(() => {
      priority = 0;
      return Promise.resolve(original);
    });
    await client.process({
      source: 'blob:page',
      id: 'page',
      get priority() {
        return priority;
      },
      signal: new AbortController().signal,
      onState: vi.fn<(state: string) => void>(),
    });
    expect(transport.request.mock.calls[1][0]).toMatch(
      /request_id=page&priority=0$/u,
    );
    expect(transport.request.mock.calls[1][1].data).toBe(original);
    expect(transport.request.mock.calls[1][1].headers).toMatchObject({
      'Content-Type': 'application/octet-stream',
      Authorization: `Bearer ${config.token}`,
    });
  });

  it('stops retrying when the reading window cancels the job', async () => {
    const client = new BridgeClient(config);
    const controller = new AbortController();
    transport.request.mockResolvedValue(response(429, { error: 'Queue full' }));
    const result = client.process({
      source: 'source',
      id: 'request',
      priority: 0,
      signal: controller.signal,
      onState: (state) => {
        if (state === 'queued') controller.abort();
      },
    });
    await expect(result).rejects.toThrow('Aborted');
    expect(transport.request).toHaveBeenCalledOnce();
  });

  it('does not retry invalid tokens or incompatible servers', async () => {
    transport.request.mockResolvedValueOnce(
      response(401, { error: 'Invalid token' }),
    );
    await expect(new BridgeClient(config).status()).rejects.toThrow('401');
    transport.request.mockResolvedValueOnce(
      response(200, { protocol: 2, fingerprint: 'next' }),
    );
    await expect(new BridgeClient(config).status()).rejects.toThrow(
      'Unsupported',
    );
  });
});
