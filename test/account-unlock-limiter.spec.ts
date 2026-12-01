import { WativeError } from 'wative-core';
import { AccountUnlockLimiter, type AccountUnlockSubject } from '../src/auth/account-unlock-limiter';
import { MintRateLimiter } from '../src/auth/mint-rate-limit';

describe('AccountUnlockLimiter', () => {
  let now = 1_000_000;
  const desk: AccountUnlockSubject = { tenantId: 'acme', workspaceSlug: 'desk-a' };
  const badPassword = () => {
    throw new WativeError('BAD_PASSWORD', 'wrong password');
  };
  const coldVault = { coldVault: true };
  const shared = { coldVault: false };

  beforeEach(() => {
    now = 1_000_000;
  });

  async function strike(limiter: AccountUnlockLimiter, slug = 'vault', options = coldVault, subject = desk): Promise<void> {
    await expect(limiter.verify(subject, slug, badPassword, options)).rejects.toMatchObject({ code: 'BAD_PASSWORD' });
  }

  async function strikes(limiter: AccountUnlockLimiter, count: number, options = coldVault): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await strike(limiter, 'vault', options);
      const failure = limiter.failureOf(desk, 'vault')!;
      if (failure.lockedUntil === undefined) now = failure.nextAllowedAt;
    }
  }

  it('backs off exponentially without extending or charging blocked retries', async () => {
    const budget = new MintRateLimiter(2);
    const limiter = new AccountUnlockLimiter(budget, () => now);
    await strike(limiter);
    const first = limiter.failureOf(desk, 'vault')!;
    expect(first.nextAllowedAt - now).toBe(1_000);

    now += 500;
    await expect(limiter.verify(desk, 'vault', async () => 'ok', coldVault)).rejects.toMatchObject({
      code: 'TEE_ACCOUNT_UNLOCK_RATE',
      details: { retryAfterSec: 1 },
    });
    expect(limiter.failureOf(desk, 'vault')).toEqual(first);
    now += 500;
    await strike(limiter);
    expect(limiter.failureOf(desk, 'vault')!.nextAllowedAt - now).toBe(2_000);
  });

  it('locks a Cold Vault account for four hours on the fifth wrong password, refusing even the right one', async () => {
    const limiter = new AccountUnlockLimiter(new MintRateLimiter(100), () => now);
    await strikes(limiter, 5);
    const attempt = jest.fn(async () => 'ok');

    await expect(limiter.verify(desk, 'vault', attempt, coldVault)).rejects.toMatchObject({
      code: 'TEE_ACCOUNT_UNLOCK_RATE',
      details: { retryAfterSec: 14_400 },
    });
    expect(attempt).not.toHaveBeenCalled();

    const lockedUntil = limiter.failureOf(desk, 'vault')!.lockedUntil!;
    now = lockedUntil - 1;
    await expect(limiter.verify(desk, 'vault', attempt, coldVault)).rejects.toMatchObject({ code: 'TEE_ACCOUNT_UNLOCK_RATE' });
    now = lockedUntil;
    await expect(limiter.verify(desk, 'vault', attempt, coldVault)).resolves.toBe('ok');
    await strike(limiter);
    expect(limiter.failureOf(desk, 'vault')!.nextAllowedAt - now).toBe(1_000);
  });

  it('never locks out an account that shares the workspace password, only backs it off', async () => {
    const limiter = new AccountUnlockLimiter(new MintRateLimiter(100), () => now);
    await strikes(limiter, 7, shared);
    const failure = limiter.failureOf(desk, 'vault')!;
    expect(failure.lockedUntil).toBeUndefined();
    expect(failure.nextAllowedAt - now).toBeLessThanOrEqual(8_000);
  });

  it('keys the lockout by tenant, workspace and account, and keeps it for a new session', async () => {
    const limiter = new AccountUnlockLimiter(new MintRateLimiter(100), () => now);
    await strikes(limiter, 5);
    const ok = async () => 'ok';
    for (const [subject, slug] of [
      [{ tenantId: 'acme', workspaceSlug: 'desk-b' }, 'vault'],
      [{ tenantId: 'other', workspaceSlug: 'desk-a' }, 'vault'],
      [desk, 'vault-b'],
    ] as const) {
      await expect(limiter.verify(subject, slug, ok, coldVault)).resolves.toBe('ok');
    }
    const reopened: AccountUnlockSubject = { tenantId: 'acme', workspaceSlug: 'desk-a' };
    await expect(limiter.verify(reopened, 'vault', ok, coldVault)).rejects.toMatchObject({ code: 'TEE_ACCOUNT_UNLOCK_RATE' });
  });

  it('does not spend the mint budget on a refusal while locked', async () => {
    const budget = new MintRateLimiter(6);
    const limiter = new AccountUnlockLimiter(budget, () => now);
    await strikes(limiter, 5);
    for (let i = 0; i < 3; i += 1) {
      await expect(limiter.verify(desk, 'vault', async () => 'ok', coldVault)).rejects.toMatchObject({ code: 'TEE_ACCOUNT_UNLOCK_RATE' });
    }
    expect(() => budget.check('acme')).not.toThrow();
  });

  it('forgets an account or a whole workspace, and prunes expired entries as it grows', async () => {
    const limiter = new AccountUnlockLimiter(new MintRateLimiter(100), () => now);
    await strike(limiter, 'a');
    await strike(limiter, 'b');
    await strike(limiter, 'c', coldVault, { tenantId: 'acme', workspaceSlug: 'desk-b' });
    limiter.forget('acme', 'desk-a', 'a');
    expect(limiter.failureOf(desk, 'a')).toBeUndefined();
    limiter.forgetWorkspace('acme', 'desk-a');
    expect(limiter.failureOf(desk, 'b')).toBeUndefined();
    expect(limiter.size).toBe(1);

    now += 61_000;
    await strike(limiter, 'd');
    expect(limiter.size).toBe(1);
  });

  it('does not count non-password core failures as strikes', async () => {
    const limiter = new AccountUnlockLimiter(new MintRateLimiter(10), () => now);
    const failure = new WativeError('PROVIDER_IO', 'storage failed');
    await expect(limiter.verify(desk, 'vault', async () => Promise.reject(failure), coldVault)).rejects.toBe(failure);
    expect(limiter.size).toBe(0);
  });
});
