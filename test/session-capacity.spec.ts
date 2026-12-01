import { memoryBudgetFromEnv, sessionCapacityFromEnv } from '../src/session/session-capacity';
import { LimitsSchema } from '../src/config/schemas';

describe('sessionCapacityFromEnv', () => {
  const names = [
    'TEE_MAX_UNLOCKED_WORKSPACES',
    'TEE_MAX_TOKEN_LEASES_PER_WORKSPACE',
    'TEE_MAX_API_KEYS_PER_WALLET',
    'TEE_MAX_QUEUED_REQUESTS_PER_WORKSPACE',
    'TEE_REQUEST_QUEUE_WAIT_MS',
  ] as const;
  const previous = new Map(names.map((name) => [name, process.env[name]]));

  afterEach(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('applies finite positive defaults', () => {
    for (const name of names) delete process.env[name];
    expect(sessionCapacityFromEnv()).toEqual({
      process: 32,
      leasesPerWorkspace: 64,
      apiKeysPerWallet: 4,
      maxQueuedRequests: 32,
      requestQueueWaitMs: 10_000,
      memory: expect.objectContaining({ perWorkspaceBytes: 4 * 1024 * 1024, perWalletBytes: 5 * 1024 }),
    });
  });

  it.each(['', '0', '-1', '1.5', 'NaN', 'Infinity', '9007199254740992'])(
    'rejects invalid process capacity %p',
    (value) => {
      process.env.TEE_MAX_UNLOCKED_WORKSPACES = value;
      expect(() => sessionCapacityFromEnv()).toThrow(
        'TEE_MAX_UNLOCKED_WORKSPACES must be a positive safe integer',
      );
    },
  );

  it('rejects an invalid per-wallet API key budget', () => {
    process.env.TEE_MAX_API_KEYS_PER_WALLET = '0';
    expect(() => sessionCapacityFromEnv()).toThrow(
      'TEE_MAX_API_KEYS_PER_WALLET must be a positive safe integer',
    );
  });

  it('rejects an invalid token lease capacity', () => {
    process.env.TEE_MAX_TOKEN_LEASES_PER_WORKSPACE = '0';
    expect(() => sessionCapacityFromEnv()).toThrow(
      'TEE_MAX_TOKEN_LEASES_PER_WORKSPACE must be a positive safe integer',
    );
  });
});

describe('tenant unlocked workspace capacity', () => {
  const base = { maxWorkspaces: 2, maxWallets: 10 };

  it('defaults to eight unlocked workspaces', () => {
    expect(LimitsSchema.parse(base).maxUnlockedWorkspaces).toBe(8);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 9_007_199_254_740_992])(
    'rejects invalid tenant capacity %p',
    (maxUnlockedWorkspaces) => {
      expect(() => LimitsSchema.parse({ ...base, maxUnlockedWorkspaces })).toThrow();
    },
  );

  it('accepts a positive safe integer override', () => {
    expect(LimitsSchema.parse({ ...base, maxUnlockedWorkspaces: 12 }).maxUnlockedWorkspaces).toBe(
      12,
    );
  });
});

describe('memoryBudgetFromEnv', () => {
  const MIB = 1024 * 1024;

  it('budgets a share of the old-generation ceiling, not of heap_size_limit', () => {
    expect(memoryBudgetFromEnv({}, 560 * MIB, ['--max-old-space-size=512', '--max-semi-space-size=16']).budgetBytes)
      .toBe(Math.floor(0.75 * 512 * MIB));
    expect(memoryBudgetFromEnv({ NODE_OPTIONS: '--max-semi-space-size=16' }, 560 * MIB, []).budgetBytes)
      .toBe(Math.floor(0.75 * 512 * MIB));
    expect(memoryBudgetFromEnv({}, 560 * MIB, []).budgetBytes).toBe(Math.floor(0.75 * 368 * MIB));
  });

  it('takes an exact byte budget over the ratio, and rejects bad values', () => {
    expect(memoryBudgetFromEnv({ TEE_HEAP_BUDGET_BYTES: '1000' }, 560 * MIB, []).budgetBytes).toBe(1000);
    expect(() => memoryBudgetFromEnv({ TEE_HEAP_BUDGET_RATIO: '0' }, 560 * MIB, [])).toThrow('TEE_HEAP_BUDGET_RATIO');
    expect(() => memoryBudgetFromEnv({ TEE_HEAP_BUDGET_RATIO: '1.5' }, 560 * MIB, [])).toThrow('TEE_HEAP_BUDGET_RATIO');
    expect(() => memoryBudgetFromEnv({ TEE_HEAP_BUDGET_BYTES: 'lots' }, 560 * MIB, [])).toThrow('TEE_HEAP_BUDGET_BYTES');
  });
});
