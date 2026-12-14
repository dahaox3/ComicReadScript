/** Reading-window scheduling, isolated from Solid and the network for testing. */
export type ChapterPage = { chapter: string; page: number; pageCount: number };

export type ReadingInput = {
  source: string;
  downloadSource?: string;
  sourceBlob?: Blob;
  chapterPage?: ChapterPage;
};

export type ReadingTarget = ReadingInput & {
  key: string;
  url: string;
  priority: number;
};

export type ImageProcessor = {
  process: (request: ImageRequest) => Promise<Blob>;
  cancel: (id: string) => Promise<unknown>;
  reprioritize: (id: string, priority: number) => Promise<unknown>;
};

export type ImageRequest = {
  source: string;
  sourceBlob?: Blob;
  chapterPage?: ChapterPage;
  id: string;
  priority: number;
  signal: AbortSignal;
  onSending?: () => void;
  onSubmitted?: (priority: number) => void;
  onState: (state: string) => void;
};
type QueueOptions = {
  processor: ImageProcessor;
  preloadLimit?: number;
  onResult: (target: ReadingTarget, url?: string) => void;
  onState: (target: ReadingTarget, state: string) => void;
  onError: (target: ReadingTarget, error: unknown) => void;
  objectUrls?: {
    create: (blob: Blob) => string;
    revoke: (url: string) => void;
  };
};

export const readingWindow = (
  visible: number[],
  count: number,
  ahead: number,
) => {
  const current = visible.filter((i) => i >= 0 && i < count);
  if (current.length === 0 && count > 0) current.push(0);
  const last = Math.max(0, ...current);
  return [
    ...current,
    ...Array.from(
      {
        length: Number.isFinite(ahead)
          ? Math.max(0, Math.min(8, Math.floor(ahead)))
          : 2,
      },
      (_, i) => last + i + 1,
    ).filter((i) => i < count),
  ];
};

type Task = {
  id: string;
  controller: AbortController;
  priority: number;
  submittedPriority?: number;
  updating: boolean;
  sent: boolean;
  releasing: boolean;
  target: ReadingTarget;
};

const inputSource = (target: ReadingInput) =>
  target.downloadSource ?? target.source;

const matchesInput = (saved: ReadingInput, current: ReadingInput) => {
  const previousPage = saved.chapterPage;
  const currentPage = current.chapterPage;
  if (previousPage || currentPage)
    return (
      saved.source === current.source &&
      previousPage?.chapter === currentPage?.chapter &&
      previousPage?.page === currentPage?.page &&
      previousPage?.pageCount === currentPage?.pageCount
    );
  // Releasing an original Blob restores its URL. A new Blob may have new pixels.
  if (
    saved.sourceBlob &&
    current.sourceBlob &&
    saved.sourceBlob !== current.sourceBlob
  )
    return false;
  const source = inputSource(current);
  return saved.source === source || saved.downloadSource === source;
};

const NEARBY_RESULT_BYTES = 32 * 1024 * 1024;

export class ReadingQueue {
  private desired = new Map<string, ReadingTarget>();
  private waitingVisible = false;
  private readonly tasks = new Map<string, Task>();
  private readonly results = new Map<
    string,
    { url: string; target: ReadingTarget; bytes: number; detached: boolean }
  >();
  private readonly attempted = new Set<string>();

  private readonly processor: ImageProcessor;
  private readonly preloadLimit: number;
  private readonly onResult: QueueOptions['onResult'];
  private readonly onState: QueueOptions['onState'];
  private readonly onError: QueueOptions['onError'];
  private readonly objectUrls: NonNullable<QueueOptions['objectUrls']>;

  constructor(options: QueueOptions) {
    this.processor = options.processor;
    this.preloadLimit = options.preloadLimit ?? 2;
    this.onResult = options.onResult;
    this.onState = options.onState;
    this.onError = options.onError;
    this.objectUrls = options.objectUrls ?? {
      create: (blob) => URL.createObjectURL(blob),
      revoke: (url) => URL.revokeObjectURL(url),
    };
  }

  private async syncPriority(task: Task) {
    if (
      task.updating ||
      task.submittedPriority === undefined ||
      task.submittedPriority === task.priority
    )
      return;
    task.updating = true;
    try {
      while (
        !task.controller.signal.aborted &&
        task.submittedPriority !== task.priority
      ) {
        const { priority } = task;
        await this.processor.reprioritize(task.id, priority);
        task.submittedPriority = priority;
      }
    } catch {
      // An already completed or cancelled subscription no longer needs promotion.
    } finally {
      task.updating = false;
      if (
        !task.controller.signal.aborted &&
        task.priority === 0 &&
        task.submittedPriority === 0
      )
        this.startDesired();
    }
  }

  private release(task: Task) {
    if (!task.sent || task.releasing) return;
    task.releasing = true;
    void this.processor
      .cancel(task.id)
      .catch(() => this.processor.cancel(task.id))
      .catch(() => {});
  }

  reconcile(
    targets: ReadingTarget[],
    retainUrls: Set<string>,
    {
      nearbySources,
      waitingVisible = false,
    }: {
      nearbySources?: ReadonlyMap<string, ReadingInput>;
      waitingVisible?: boolean;
    } = {},
  ) {
    this.waitingVisible = waitingVisible;
    const previous = this.desired;
    this.desired = new Map();
    for (const target of targets) {
      const saved = this.desired.get(target.key);
      if (!saved || target.priority < saved.priority)
        this.desired.set(target.key, target);
    }
    for (const [key, task] of this.tasks) {
      const target = this.desired.get(key);
      if (!target || !matchesInput(task.target, target)) {
        this.onState(task.target, 'cancelled');
        task.controller.abort();
        this.release(task);
        this.tasks.delete(key);
        this.attempted.delete(key);
      } else if (task.priority !== target.priority) {
        task.priority = target.priority;
        void this.syncPriority(task);
      }
    }
    const keepNearby = new Set<string>();
    let remaining = NEARBY_RESULT_BYTES;
    for (const [key, source] of nearbySources ?? []) {
      const result = this.results.get(key);
      if (
        result &&
        result.bytes <= remaining &&
        matchesInput(result.target, source)
      ) {
        keepNearby.add(key);
        remaining -= result.bytes;
        if (keepNearby.size === 2) break;
      }
    }
    for (const [key, result] of this.results) {
      const target = this.desired.get(key);
      if (target && matchesInput(result.target, target)) continue;
      // Keep the original while the user switches to its translated variant.
      if (
        !target &&
        retainUrls.has(result.target.url) &&
        key.endsWith('\0original')
      )
        continue;
      if (keepNearby.has(key)) {
        if (!result.detached) this.onResult(result.target, undefined);
        result.detached = true;
        continue;
      }
      if (!result.detached) this.onResult(result.target, undefined);
      this.objectUrls.revoke(result.url);
      this.results.delete(key);
      this.attempted.delete(key);
    }
    for (const key of this.attempted)
      if (!this.desired.has(key) && !this.results.has(key))
        this.attempted.delete(key);
    for (const target of this.desired.values()) {
      const result = this.results.get(target.key);
      if (result && (result.detached || !previous.has(target.key))) {
        result.detached = false;
        this.onResult(target, result.url);
      }
    }
    this.startDesired();
  }

  private startDesired() {
    // Visible images claim the service before later pages compete for bandwidth.
    for (const target of this.desired.values())
      if (target.priority === 0) this.start(target);
    // A slower visible original may still be loading while the next page
    // is ready. Don't put new preloads in front of it on the GPU.
    if (this.waitingVisible) return;
    const running = [...this.tasks.values()];
    if (running.some((t) => t.priority === 0 && t.submittedPriority !== 0))
      return;
    // The preference controls how far to look ahead, not simultaneous uploads.
    let available =
      this.preloadLimit - running.filter((t) => t.priority > 0).length;
    for (const target of this.desired.values()) {
      if (available <= 0) break;
      if (target.priority > 0 && this.start(target)) available -= 1;
    }
  }

  private start(target: ReadingTarget) {
    if (this.results.has(target.key) || this.attempted.has(target.key))
      return false;
    this.attempted.add(target.key);
    const id = crypto.randomUUID();
    const controller = new AbortController();
    const task: Task = {
      id,
      controller,
      priority: target.priority,
      updating: false,
      sent: false,
      releasing: false,
      target,
    };
    this.tasks.set(target.key, task);
    let lastState = 'queued';
    this.onState(target, lastState);
    void this.processor
      .process({
        source: inputSource(target),
        sourceBlob: target.sourceBlob,
        chapterPage: target.chapterPage,
        id,
        get priority() {
          return task.priority;
        },
        onSending: () => {
          task.sent = true;
        },
        onSubmitted: (priority) => {
          if (this.tasks.get(target.key) !== task) return;
          task.submittedPriority = priority;
          void this.syncPriority(task);
          this.startDesired();
        },
        signal: controller.signal,
        onState: (state) => {
          if (lastState === state || this.tasks.get(target.key) !== task)
            return;
          lastState = state;
          this.onState(target, state);
        },
      })
      .then((blob) => {
        if (
          controller.signal.aborted ||
          this.tasks.get(target.key) !== task ||
          !this.desired.has(target.key)
        )
          return;
        const url = this.objectUrls.create(blob);
        this.results.set(target.key, {
          url,
          target,
          bytes: blob.size,
          detached: false,
        });
        this.onResult(target, url);
        return this.onState(target, 'ready');
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && this.tasks.get(target.key) === task)
          this.onError(target, error);
      })
      .finally(() => {
        // Also remove server-side subscriptions after successful downloads.
        this.release(task);
        if (this.tasks.get(target.key) !== task) return;
        this.tasks.delete(target.key);
        this.startDesired();
      });
    return true;
  }

  dispose() {
    this.reconcile([], new Set());
    this.attempted.clear();
  }
}
