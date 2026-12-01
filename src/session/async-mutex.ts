/** Why a waiter gave up before it was granted the lock. */
export type QueueRefusalReason = 'queue_full' | 'wait_timeout' | 'client_closed' | 'shutting_down';

/** Thrown to a waiter that was refused or abandoned before its task started; a started task is never interrupted. */
export class QueueRefusal extends Error {
  constructor(readonly reason: QueueRefusalReason) {
    super(`queued work refused: ${reason}`);
  }
}

/** Optional bounds for one waiter: refuse past maxWaiting queued, give up after waitMs, or when signal aborts (its reason names why). */
export interface QueueLimits {
  readonly maxWaiting?: number;
  readonly waitMs?: number;
  readonly signal?: AbortSignal;
}

/** A small FIFO mutex whose queue survives a rejecting task; a waiter that gives up keeps its place until its predecessor finishes, then passes the lock on. */
export class AsyncMutex {
  #tail: Promise<void> = Promise.resolve();
  #pending = 0;

  get waiting(): number {
    return Math.max(0, this.#pending - 1);
  }

  async runExclusive<T>(fn: () => T | Promise<T>, limits?: QueueLimits): Promise<T> {
    if (limits?.maxWaiting !== undefined && this.#pending > limits.maxWaiting) {
      throw new QueueRefusal('queue_full');
    }
    if (limits?.signal?.aborted) throw new QueueRefusal(refusalReason(limits.signal));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.#tail;
    this.#tail = previous.then(() => gate);

    this.#pending += 1;
    try {
      await waitForTurn(previous, limits);
    } catch (refusal) {
      this.#pending -= 1;
      void previous.then(release);
      throw refusal;
    }
    try {
      if (limits?.signal?.aborted) throw new QueueRefusal(refusalReason(limits.signal));
      return await fn();
    } finally {
      this.#pending -= 1;
      release();
    }
  }
}

/** Resolve when the predecessor releases, or reject when the waiter's deadline passes or its signal aborts first. */
function waitForTurn(previous: Promise<void>, limits?: QueueLimits): Promise<void> {
  const signal = limits?.signal;
  const waitMs = limits?.waitMs;
  if (signal === undefined && waitMs === undefined) return previous;
  return new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const settle = (outcome: () => void): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      outcome();
    };
    const onAbort = (): void => settle(() => reject(new QueueRefusal(refusalReason(signal!))));
    void previous.then(() => settle(resolve));
    if (waitMs !== undefined) {
      timer = setTimeout(() => settle(() => reject(new QueueRefusal('wait_timeout'))), Math.max(0, waitMs));
      timer.unref?.();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** The abort reason when it is a known refusal; anything else counts as the client going away. */
function refusalReason(signal: AbortSignal): QueueRefusalReason {
  return signal.reason === 'shutting_down' ? 'shutting_down' : 'client_closed';
}

/** Lazily allocates per-key mutexes and drops them after the last waiter. */
export class KeyedMutex {
  readonly #slots = new Map<string, { mutex: AsyncMutex; users: number }>();

  async runExclusive<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    const slot = this.#slots.get(key) ?? { mutex: new AsyncMutex(), users: 0 };
    slot.users += 1;
    this.#slots.set(key, slot);
    try {
      return await slot.mutex.runExclusive(fn);
    } finally {
      slot.users -= 1;
      if (slot.users === 0 && this.#slots.get(key) === slot) this.#slots.delete(key);
    }
  }
}
