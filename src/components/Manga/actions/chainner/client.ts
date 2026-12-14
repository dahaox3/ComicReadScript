import { type RequestDetails, downloadImg, request } from 'request';

import { type ImageRequest } from './queue';

export type BridgeStatus = {
  protocol: number;
  binary_upload?: boolean;
  wait_for_state?: boolean;
  chapter_requests?: boolean;
  inline_result?: boolean;
  fingerprint: string;
  paused: boolean;
  queued: number;
};

export type BridgeJob = {
  id: string;
  state: 'queued' | 'processing' | 'ready' | 'cancelled' | 'failed';
  cached: boolean;
  cache_ticket?: string;
  error?: string;
  image?: string;
  mime?: string;
};

export type BridgeConfig = { serverUrl: string; token: string };

const privateIPv4 = (hostname: string) =>
  /^(?:10\.\d+|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+$/u.test(hostname);

export const isLanBridge = (serverUrl: string) => {
  try {
    const url = new URL(serverUrl);
    return (
      url.protocol === 'http:' &&
      !url.username &&
      !url.password &&
      privateIPv4(url.hostname)
    );
  } catch {
    return false;
  }
};

export const isColabRelay = (serverUrl: string) =>
  /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/u.test(
    serverUrl.trim(),
  );

export const isLocalBridge = (serverUrl: string) => {
  try {
    const url = new URL(serverUrl);
    return (
      url.protocol === 'http:' &&
      !url.username &&
      !url.password &&
      (privateIPv4(url.hostname) ||
        ['127.0.0.1', 'localhost'].includes(url.hostname))
    );
  } catch {
    return false;
  }
};

export class BridgeHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(`chaiNNer HTTP ${status}: ${message}`);
    this.name = 'BridgeHttpError';
    this.status = status;
  }
}

const delay = (signal: AbortSignal, milliseconds: number) =>
  new Promise<void>((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
  });

export class BridgeClient {
  private binaryUpload = false;
  private inlineResult = false;
  private waitForState = false;
  private fingerprint = '';
  // A Blob is immutable. URLs may be reused for new pixels, so never key by URL.
  private tickets = new WeakMap<Blob, string>();
  readonly baseUrl: string;
  readonly lan: boolean;
  readonly remote: boolean;
  private readonly token: string;

  constructor(config: BridgeConfig) {
    const url = new URL(config.serverUrl);
    this.remote = isColabRelay(config.serverUrl);
    this.lan = isLanBridge(config.serverUrl);
    if (!this.remote && !isLocalBridge(config.serverUrl))
      throw new Error(
        'Use a local HTTP address, a private LAN IPv4 address, or the Google Apps Script /exec URL.',
      );
    const tokenLength = this.remote ? 32 : 16;
    if (!this.lan && config.token.length < tokenLength)
      throw new Error(
        `Use an access token of at least ${tokenLength} characters.`,
      );
    this.baseUrl = this.remote ? url.href : url.origin;
    this.token = this.lan ? '' : config.token;
  }

  async api<T>(path: string, details: RequestDetails<T> = {}): Promise<T> {
    const res = await request<T>(`${this.baseUrl}/v1${path}`, {
      responseType: 'json',
      timeout: 15_000,
      noTip: true,
      noCheckCode: true,
      fetch: false,
      ...(this.lan ? { anonymous: true } : {}),
      ...details,
      headers: {
        ...details.headers,
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
    });
    if (res.status !== 200) {
      const data = res.response;
      const message =
        data instanceof Blob
          ? await data.text()
          : JSON.stringify(data || res.responseText);
      throw new BridgeHttpError(res.status, message);
    }
    return res.response;
  }

  private async relay<T>(
    action: string,
    fields: Record<string, unknown> = {},
    options: { signal?: AbortSignal; timeout?: number } = {},
  ): Promise<T> {
    const { signal, timeout = 15_000 } = options;
    const res = await request<{ status: number; data: T & { error?: string } }>(
      this.baseUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        data: JSON.stringify({ action, token: this.token, ...fields }),
        responseType: 'json',
        timeout,
        signal,
        anonymous: true,
        noTip: true,
        noCheckCode: true,
        fetch: false,
      },
    ).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      throw new BridgeHttpError(503, 'Cannot reach the Colab relay.');
    });
    if (res.status !== 200)
      throw new BridgeHttpError(res.status, 'Cannot reach the Colab relay.');
    const envelope = res.response;
    if (!envelope || !Number.isInteger(envelope.status))
      throw new Error(
        'Check the Apps Script /exec deployment and access settings.',
      );
    if (envelope.status !== 200)
      throw new BridgeHttpError(
        envelope.status,
        envelope.data?.error ?? 'Colab relay error.',
      );
    return envelope.data;
  }

  async status(signal?: AbortSignal) {
    const status = this.remote
      ? await this.relay<BridgeStatus>('status', {}, { signal })
      : await this.api<BridgeStatus>('/status', { signal });
    if (
      status.protocol !== 1 ||
      !status.fingerprint ||
      (this.remote && status.chapter_requests !== true)
    )
      throw new Error('Unsupported chaiNNer image service.');
    if (this.fingerprint !== status.fingerprint) {
      this.fingerprint = status.fingerprint;
      this.tickets = new WeakMap();
    }
    this.binaryUpload = status.binary_upload === true;
    this.inlineResult = status.inline_result === true;
    this.waitForState = !this.remote && status.wait_for_state === true;
    return status;
  }

  private async readTicket(ticket: string, { signal, onState }: ImageRequest) {
    const deadline = Date.now() + 60_000;
    while (true) {
      signal.throwIfAborted();
      onState('receiving');
      try {
        // Reading the cache creates no job that needs cancellation or release.
        return await this.api<Blob>(`/cache/${ticket}`, {
          responseType: 'blob',
          timeout: 60_000,
          signal,
        });
      } catch (error) {
        if (!(error instanceof BridgeHttpError)) throw error;
        if (error.status === 404) return;
        if (![429, 503].includes(error.status) || Date.now() >= deadline)
          throw error;
        onState('queued');
        await delay(signal, 300);
      }
    }
  }

  async process(imageRequest: ImageRequest): Promise<Blob> {
    const { source, id, signal, onState, chapterPage } = imageRequest;
    if (this.remote && !chapterPage)
      throw new Error('Open a public chapter page to use Colab upscaling.');
    const { tickets } = this;
    let blob: Blob | undefined;
    if (!this.remote) {
      blob = imageRequest.sourceBlob;
      const ticket = blob && tickets.get(blob);
      if (blob && ticket) {
        const cached = await this.readTicket(ticket, imageRequest);
        if (cached) return cached;
        // Eviction, cache clear or a restarted bridge. Upload the same bytes.
        if (tickets.get(blob) === ticket) tickets.delete(blob);
      }
      if (!blob) {
        onState('downloading');
        blob = await downloadImg(source, { signal, noTip: true });
      }
    } else if (imageRequest.priority > 0) {
      // Give the visible page time to claim the worker before speculative work.
      await delay(signal, 160);
    }
    signal.throwIfAborted();
    const form = blob && !this.binaryUpload ? new FormData() : undefined;
    if (form && blob) {
      form.append('image', blob, 'page');
      form.append('request_id', id);
    }
    const pollInterval = this.remote ? 850 : 300;
    const deadline = Date.now() + 10 * 60_000;
    let requestStarted = performance.now();
    let job: BridgeJob;
    while (true) {
      signal.throwIfAborted();
      try {
        onState(this.remote ? 'requesting' : 'uploading');
        const { priority } = imageRequest;
        form?.set('priority', String(priority));
        const route = form
          ? '/jobs'
          : `/jobs?request_id=${encodeURIComponent(id)}&priority=${priority}`;
        signal.throwIfAborted();
        imageRequest.onSending?.();
        requestStarted = performance.now();
        job = this.remote
          ? await this.relay<BridgeJob>(
              'submit',
              { id, priority, ...chapterPage },
              { signal },
            )
          : await this.api<BridgeJob>(route, {
              method: 'POST',
              data: form ?? blob,
              headers: form
                ? {}
                : { 'Content-Type': 'application/octet-stream' },
              timeout: 60_000,
              signal,
            });
        imageRequest.onSubmitted?.(priority);
        break;
      } catch (error) {
        if (
          !(error instanceof BridgeHttpError) ||
          ![429, 503].includes(error.status) ||
          Date.now() >= deadline
        )
          throw error;
        onState('queued');
        await delay(signal, pollInterval);
      }
    }
    while (job.state !== 'ready') {
      signal.throwIfAborted();
      onState(job.state);
      if (job.state === 'failed' || job.state === 'cancelled')
        throw new Error(job.error || job.state);
      if (Date.now() > deadline) throw new Error('chaiNNer job timed out.');
      const previous = job.state;
      if (!this.waitForState) {
        // Preserve the request rate without adding a full idle interval after
        // a slow relay round trip.
        const remaining = pollInterval - (performance.now() - requestStarted);
        if (remaining > 0) await delay(signal, remaining);
      }
      signal.throwIfAborted();
      requestStarted = performance.now();
      job = this.remote
        ? await this.relay<BridgeJob>(
            this.inlineResult ? 'poll' : 'job',
            { id },
            { signal },
          )
        : await this.api<BridgeJob>(
            `/jobs/${id}${this.waitForState ? `?wait_while=${previous}` : ''}`,
            { signal },
          );
      // Back off if a saturated server returns a snapshot immediately.
      // After a genuine long poll, subscribe again without leaving a gap.
      if (this.waitForState && job.state === previous) {
        const backoff = 150 - (performance.now() - requestStarted);
        if (backoff > 0) await delay(signal, backoff);
      }
    }
    onState('receiving');
    if (this.remote) {
      const { image, mime } = job.image
        ? job
        : await this.relay<{ image: string; mime: string }>(
            'result',
            { id },
            { signal, timeout: 60_000 },
          );
      if (mime !== 'image/webp' || !image)
        throw new Error('Invalid Colab image result.');
      const bytesType = Uint8Array as Uint8ArrayConstructor & {
        fromBase64?: (text: string) => Uint8Array<ArrayBuffer>;
      };
      if (bytesType.fromBase64)
        return new Blob([bytesType.fromBase64(image)], { type: mime });
      const decoded = atob(image);
      const bytes = new Uint8Array(decoded.length);
      for (let i = 0; i < decoded.length; i++)
        bytes[i] = decoded.codePointAt(i) ?? 0;
      return new Blob([bytes], { type: mime });
    }
    if (
      imageRequest.sourceBlob &&
      job.cache_ticket &&
      /^[a-f0-9]{32}$/u.test(job.cache_ticket)
    )
      tickets.set(imageRequest.sourceBlob, job.cache_ticket);
    return await this.api<Blob>(`/jobs/${id}/result`, {
      responseType: 'blob',
      timeout: 60_000,
      signal,
    });
  }

  cancel(id: string) {
    return this.remote
      ? this.relay<BridgeJob>('cancel', { id })
      : this.api<BridgeJob>(`/jobs/${id}`, { method: 'DELETE' });
  }

  reprioritize(id: string, priority: number) {
    if (this.remote) return this.relay<BridgeJob>('priority', { id, priority });
    return this.api<BridgeJob>(`/jobs/${id}/priority`, {
      method: 'POST',
      data: JSON.stringify({ priority }),
    });
  }

  clearCache() {
    this.tickets = new WeakMap();
    return this.remote
      ? this.relay('clear')
      : this.api('/cache', { method: 'DELETE' });
  }
}
