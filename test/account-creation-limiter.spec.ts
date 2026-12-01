import {
  AccountCreationLimiter,
  accountCreationRateFromEnv,
} from '../src/session/account-creation-limiter';

describe('AccountCreationLimiter', () => {
  it('defaults to 10 a minute and rejects out-of-range settings', () => {
    expect(accountCreationRateFromEnv({})).toBe(10);
    expect(accountCreationRateFromEnv({ TEE_ACCOUNT_CREATE_RATE_LIMIT: '30' })).toBe(30);
    for (const value of ['0', '-1', '1.5', 'abc', '10001']) {
      expect(() => accountCreationRateFromEnv({ TEE_ACCOUNT_CREATE_RATE_LIMIT: value })).toThrow(
        'TEE_ACCOUNT_CREATE_RATE_LIMIT must be an integer between 1 and 10000',
      );
    }
  });

  it('refuses past the budget with a Retry-After no longer than the window, per tenant', () => {
    let now = 1_000_000;
    const limiter = new AccountCreationLimiter(2, () => now);
    limiter.admit('acme');
    now += 10_000;
    limiter.admit('acme');
    limiter.admit('other');

    expect(() => limiter.admit('acme')).toThrow(
      expect.objectContaining({ code: 'TEE_ACCOUNT_CREATE_RATE', details: { retryAfterSec: 50 } }),
    );
    now += 50_001;
    expect(() => limiter.admit('acme')).not.toThrow();
  });

  it('undoes exactly one charge, once', () => {
    const limiter = new AccountCreationLimiter(1, () => 5_000);
    const refund = limiter.admit('acme');
    refund();
    refund();
    limiter.admit('acme');
    expect(() => limiter.admit('acme')).toThrow(expect.objectContaining({ code: 'TEE_ACCOUNT_CREATE_RATE' }));
  });
});
