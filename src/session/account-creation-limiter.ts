// Per-tenant one-minute budget for account creation; a charge is refunded only when the create is refused before core is reached.
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { retryAfterSeconds } from '../common/retry-after';
import { TeeError } from '../common/tee-error';

const WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT = 10;
const MAX_RATE_LIMIT = 10_000;
const CoercedRate = z.coerce.number().int().positive().safe().max(MAX_RATE_LIMIT);

export const ACCOUNT_CREATION_RATE = Symbol('ACCOUNT_CREATION_RATE');
export const ACCOUNT_CREATION_CLOCK = Symbol('ACCOUNT_CREATION_CLOCK');
export type AccountCreationClock = () => number;

export function accountCreationRateFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const value = env.TEE_ACCOUNT_CREATE_RATE_LIMIT;
  const parsed = CoercedRate.safeParse(value === undefined ? DEFAULT_RATE_LIMIT : value);
  if (!parsed.success) {
    throw new Error(`TEE_ACCOUNT_CREATE_RATE_LIMIT must be an integer between 1 and ${MAX_RATE_LIMIT}`);
  }
  return parsed.data;
}

/** Keyed by authenticated tenant ids only, so the key set is the boot-time tenant table. */
@Injectable()
export class AccountCreationLimiter {
  readonly #hits = new Map<string, number[]>();
  readonly #maxPerMinute: number;
  readonly #now: AccountCreationClock;

  constructor(
    @Inject(ACCOUNT_CREATION_RATE) maxPerMinute: number,
    @Inject(ACCOUNT_CREATION_CLOCK) clock: AccountCreationClock,
  ) {
    const parsed = CoercedRate.safeParse(maxPerMinute);
    if (!parsed.success) throw new Error(`account creation rate must be an integer between 1 and ${MAX_RATE_LIMIT}`);
    this.#maxPerMinute = parsed.data;
    this.#now = clock;
  }

  admit(tenantId: string): () => void {
    const now = this.#now();
    const recent = (this.#hits.get(tenantId) ?? []).filter((hit) => hit > now - WINDOW_MS);
    if (recent.length >= this.#maxPerMinute) {
      this.#hits.set(tenantId, recent);
      throw new TeeError('TEE_ACCOUNT_CREATE_RATE', 'account creation is temporarily unavailable', {
        retryAfterSec: retryAfterSeconds(recent[0]! + WINDOW_MS, now, WINDOW_MS / 1000),
      });
    }
    recent.push(now);
    this.#hits.set(tenantId, recent);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const hits = this.#hits.get(tenantId);
      const index = hits ? hits.indexOf(now) : -1;
      if (hits && index >= 0) hits.splice(index, 1);
      if (hits && hits.length === 0) this.#hits.delete(tenantId);
    };
  }
}
