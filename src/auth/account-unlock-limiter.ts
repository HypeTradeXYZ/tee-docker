import { Inject, Injectable, Logger } from '@nestjs/common';
import { WativeError } from 'wative-core';
import { TeeError } from '../common/tee-error';
import { MintRateLimiter } from './mint-rate-limit';
import { retryAfterSeconds } from '../common/retry-after';
import { reportAccountLockout } from '../observability/sentry-report';

export const ACCOUNT_UNLOCK_CLOCK = Symbol('ACCOUNT_UNLOCK_CLOCK');
export type AccountUnlockClock = () => number;

export interface AccountUnlockFailure {
  readonly failures: number;
  readonly nextAllowedAt: number;
  readonly expiresAt: number;
  readonly lockedUntil?: number;
}

/** The workspace an unlock attempt targets; any session satisfies it. */
export interface AccountUnlockSubject {
  readonly tenantId: string;
  readonly workspaceSlug: string;
}

const RETENTION_MS = 60_000;
const MAX_FAILURES = 5;
const MAX_BACKOFF_MS = 8_000;
const LOCKOUT_MS = 4 * 3600 * 1000;

/** Explicit-unlock failures, process-wide per tenant, workspace and account (a new session never resets them); five wrong passwords lock a Cold Vault account for four hours. */
@Injectable()
export class AccountUnlockLimiter {
  private readonly logger = new Logger(AccountUnlockLimiter.name);
  readonly #entries = new Map<string, AccountUnlockFailure>();
  private readonly now: AccountUnlockClock;

  constructor(
    private readonly sharedBudget: MintRateLimiter,
    @Inject(ACCOUNT_UNLOCK_CLOCK) clock: AccountUnlockClock,
  ) {
    this.now = clock;
  }

  get size(): number {
    return this.#entries.size;
  }

  failureOf(subject: AccountUnlockSubject, accountSlug: string): AccountUnlockFailure | undefined {
    const entry = this.#entries.get(entryKey(subject.tenantId, subject.workspaceSlug, accountSlug));
    return entry && this.now() < entry.expiresAt ? entry : undefined;
  }

  async verify<T>(
    subject: AccountUnlockSubject,
    accountSlug: string,
    attempt: () => T | Promise<T>,
    options: { readonly coldVault: boolean } = { coldVault: true },
  ): Promise<T> {
    const now = this.now();
    const key = entryKey(subject.tenantId, subject.workspaceSlug, accountSlug);
    const entry = this.#entries.get(key);
    if (entry && now >= entry.expiresAt) this.#entries.delete(key);
    else if (entry?.lockedUntil !== undefined && now < entry.lockedUntil) {
      throw new TeeError('TEE_ACCOUNT_UNLOCK_RATE', 'account unlock temporarily unavailable', {
        retryAfterSec: retryAfterSeconds(entry.lockedUntil, now, LOCKOUT_MS / 1000),
      });
    } else if (entry && now < entry.nextAllowedAt) {
      throw new TeeError('TEE_ACCOUNT_UNLOCK_RATE', 'account unlock temporarily unavailable', {
        retryAfterSec: retryAfterSeconds(entry.nextAllowedAt, now, MAX_BACKOFF_MS / 1000),
      });
    }

    this.sharedBudget.check(subject.tenantId);

    try {
      const result = await attempt();
      this.#entries.delete(key);
      return result;
    } catch (error) {
      if (error instanceof WativeError && error.code === 'BAD_PASSWORD') {
        this.recordFailure(subject, accountSlug, key, now, options.coldVault);
      }
      throw error;
    }
  }

  forget(tenantId: string, workspaceSlug: string, accountSlug: string): void {
    this.#entries.delete(entryKey(tenantId, workspaceSlug, accountSlug));
  }

  forgetWorkspace(tenantId: string, workspaceSlug: string): void {
    const prefix = entryKey(tenantId, workspaceSlug, '');
    for (const key of [...this.#entries.keys()]) {
      if (key.startsWith(prefix)) this.#entries.delete(key);
    }
  }

  private recordFailure(
    subject: AccountUnlockSubject,
    accountSlug: string,
    key: string,
    now: number,
    coldVault: boolean,
  ): void {
    for (const [candidate, entry] of this.#entries) {
      if (now >= entry.expiresAt) this.#entries.delete(candidate);
    }
    const previous = this.#entries.get(key);
    const failures = (previous ? previous.failures : 0) + 1;
    if (coldVault && failures >= MAX_FAILURES) {
      const lockedUntil = now + LOCKOUT_MS;
      this.#entries.set(key, { failures, nextAllowedAt: lockedUntil, expiresAt: lockedUntil, lockedUntil });
      this.logger.warn({
        event: 'account_unlock_locked_out',
        tenantId: subject.tenantId,
        workspaceSlug: subject.workspaceSlug,
        accountSlug,
        lockedUntil: new Date(lockedUntil).toISOString(),
      });
      reportAccountLockout(subject.tenantId);
      return;
    }
    const backoffMs = Math.min(1_000 * 2 ** (Math.min(failures, MAX_FAILURES) - 1), MAX_BACKOFF_MS);
    this.#entries.set(key, { failures, nextAllowedAt: now + backoffMs, expiresAt: now + RETENTION_MS });
  }
}

function entryKey(tenantId: string, workspaceSlug: string, accountSlug: string): string {
  return `${tenantId}\u0000${workspaceSlug}\u0000${accountSlug}`;
}
