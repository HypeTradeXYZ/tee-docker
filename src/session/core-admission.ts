// Process-wide FIFO admission for main-thread core work (derive, account unlock, workspace open): requests wait briefly then get 503, background jobs wait.
import { BeforeApplicationShutdown, Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { TeeError } from '../common/tee-error';

export type CoreMode = 'request' | 'background';

export interface CoreAdmissionConfig {
  readonly permits: number;
  readonly waitMs: number;
}

export const CORE_ADMISSION_CONFIG = Symbol('CORE_ADMISSION_CONFIG');

const Permits = z.coerce.number().int().positive().max(64);
const WaitMs = z.coerce.number().int().positive().max(600_000);

export function coreAdmissionConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CoreAdmissionConfig {
  const permits = Permits.safeParse(env.TEE_MAX_CONCURRENT_CORE_OPS ?? 1);
  if (!permits.success) throw new Error('TEE_MAX_CONCURRENT_CORE_OPS must be an integer between 1 and 64');
  const waitMs = WaitMs.safeParse(env.TEE_CORE_OP_WAIT_MS ?? 5_000);
  if (!waitMs.success) throw new Error('TEE_CORE_OP_WAIT_MS must be an integer between 1 and 600000');
  return { permits: permits.data, waitMs: waitMs.data };
}

/** The 503 every overload refusal shares: nothing ran, retry after the hint. */
export function serviceBusy(reason: string): TeeError {
  return new TeeError('TEE_SERVICE_BUSY', 'the service is busy', { retryAfterSec: 2, reason });
}

interface Waiter {
  readonly grant: (release: () => void) => void;
  readonly refuse: (error: TeeError) => void;
  timer?: NodeJS.Timeout;
}

/** Hands out a release callback per permit; release is idempotent and admits the next waiter in arrival order. */
@Injectable()
export class CoreAdmission implements BeforeApplicationShutdown {
  readonly #queue: Waiter[] = [];
  #active = 0;
  #closed = false;

  constructor(@Inject(CORE_ADMISSION_CONFIG) private readonly config: CoreAdmissionConfig) {}

  get active(): number {
    return this.#active;
  }

  get waiting(): number {
    return this.#queue.length;
  }

  acquire(mode: CoreMode = 'request'): Promise<() => void> {
    if (this.#closed) return Promise.reject(serviceBusy('shutting_down'));
    if (this.#active < this.config.permits && this.#queue.length === 0) {
      this.#active += 1;
      return Promise.resolve(this.#releaser());
    }
    return new Promise((grant, refuse) => {
      const waiter: Waiter = { grant, refuse };
      if (mode === 'request') {
        waiter.timer = setTimeout(() => {
          const index = this.#queue.indexOf(waiter);
          if (index >= 0) this.#queue.splice(index, 1);
          refuse(serviceBusy('core_busy'));
        }, this.config.waitMs);
        waiter.timer.unref?.();
      }
      this.#queue.push(waiter);
    });
  }

  close(): void {
    this.#closed = true;
    for (const waiter of this.#queue.splice(0)) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.refuse(serviceBusy('shutting_down'));
    }
  }

  beforeApplicationShutdown(): void {
    this.close();
  }

  #releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active -= 1;
      while (this.#active < this.config.permits && this.#queue.length > 0) {
        const next = this.#queue.shift()!;
        if (next.timer) clearTimeout(next.timer);
        this.#active += 1;
        next.grant(this.#releaser());
      }
    };
  }
}
