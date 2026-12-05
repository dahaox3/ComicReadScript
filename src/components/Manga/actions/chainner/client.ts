import { type RequestDetails, downloadImg, request } from 'request';

import { type ImageRequest } from './queue';

export type BridgeStatus = {
  protocol: number;
  binary_upload?: boolean;
  fingerprint: string;
  paused: boolean;
  queued: number;
};

export type BridgeJob = {
  id: string;
  state: 'queued' | 'processing' | 'ready' | 'cancelled' | 'failed';
  cached: boolean;
  error?: string;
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

export class BridgeHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(`chaiNNer HTTP ${status}: ${message}`);
    this.name = 'BridgeHttpError';
    this.status = status;
  }
}

const delay = (signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted);
      resolve();
    }, 300);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
  });

export class BridgeClient {
  private binaryUpload = false;
  readonly baseUrl: string;
  readonly lan: boolean;
  private readonly token: string;

  constructor(config: BridgeConfig) {
    const url = new URL(config.serverUrl);
    this.lan = isLanBridge(config.serverUrl);
    if (
      url.protocol !== 'http:' ||
      url.username ||
      url.password ||
      (!this.lan && !['127.0.0.1', 'localhost'].includes(url.hostname))
    )
      throw new Error(
        'Use a local HTTP address or a private LAN IPv4 address.',
      );
    if (!this.lan && config.token.length < 16)
      throw new Error('Use an access token of at least 16 characters.');
    this.baseUrl = url.origin;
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

  async status(signal?: AbortSignal) {
    const status = await this.api<BridgeStatus>('/status', { signal });
    if (status.protocol !== 1 || !status.fingerprint)
      throw new Error('Unsupported chaiNNer image service.');
    this.binaryUpload = status.binary_upload === true;
    return status;
  }

  async process(imageRequest: ImageRequest): Promise<Blob> {
    const { source, id, signal, onState } = imageRequest;
    onState('downloading');
    const blob = await downloadImg(source, { signal, noTip: true });
    signal.throwIfAborted();
    const form = this.binaryUpload ? undefined : new FormData();
    form?.append('image', blob, 'page');
    form?.append('request_id', id);
    const deadline = Date.now() + 10 * 60_000;
    let job: BridgeJob;
    while (true) {
      signal.throwIfAborted();
      try {
        onState('uploading');
        const { priority } = imageRequest;
        form?.set('priority', String(priority));
        const route = form
          ? '/jobs'
          : `/jobs?request_id=${encodeURIComponent(id)}&priority=${priority}`;
        job = await this.api<BridgeJob>(route, {
          method: 'POST',
          data: form ?? blob,
          headers: form ? {} : { 'Content-Type': 'application/octet-stream' },
          timeout: 60_000,
          signal,
        });
        if (job.state === 'queued') imageRequest.onSubmitted?.(priority);
        break;
      } catch (error) {
        if (
          !(error instanceof BridgeHttpError) ||
          ![429, 503].includes(error.status) ||
          Date.now() >= deadline
        )
          throw error;
        onState('queued');
        await delay(signal);
      }
    }
    while (job.state !== 'ready') {
      signal.throwIfAborted();
      onState(job.state);
      if (job.state === 'failed' || job.state === 'cancelled')
        throw new Error(job.error || job.state);
      if (Date.now() > deadline) throw new Error('chaiNNer job timed out.');
      await delay(signal);
      job = await this.api<BridgeJob>(`/jobs/${id}`, { signal });
    }
    onState('receiving');
    return await this.api<Blob>(`/jobs/${id}/result`, {
      responseType: 'blob',
      timeout: 60_000,
      signal,
    });
  }

  cancel(id: string) {
    return this.api<BridgeJob>(`/jobs/${id}`, { method: 'DELETE' });
  }

  reprioritize(id: string, priority: number) {
    return this.api<BridgeJob>(`/jobs/${id}/priority`, {
      method: 'POST',
      data: JSON.stringify({ priority }),
    });
  }

  clearCache() {
    return this.api('/cache', { method: 'DELETE' });
  }
}
