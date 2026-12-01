import { bufferConfigFromEnv } from '../src/session/buffer-config';

describe('bufferConfigFromEnv', () => {
  it('refills a one-wallet buffer once it is empty', () => {
    expect(bufferConfigFromEnv({ BUFFER_SIZE: '1' }))
      .toEqual({ enabled: true, batchSize: 1, lowWatermark: 1, seedBudgetMs: 5_000 });
  });

  it('refills larger buffers at half, clamps the batch, and stays off when unset or invalid', () => {
    expect(bufferConfigFromEnv({ BUFFER_SIZE: '50' }))
      .toEqual({ enabled: true, batchSize: 50, lowWatermark: 25, seedBudgetMs: 5_000 });
    expect(bufferConfigFromEnv({ BUFFER_SIZE: '5000' }))
      .toEqual({ enabled: true, batchSize: 500, lowWatermark: 250, seedBudgetMs: 5_000 });
    for (const value of [undefined, '0', '-3', '1.5', 'many']) {
      expect(bufferConfigFromEnv(value === undefined ? {} : { BUFFER_SIZE: value })).toEqual({
        enabled: false, batchSize: 0, lowWatermark: 0, seedBudgetMs: 5_000,
      });
    }
  });

  it('bounds one seed-allocated call to 5 s by default, and stops boot on a budget outside 100-30000 ms', () => {
    expect(bufferConfigFromEnv({}).seedBudgetMs).toBe(5_000);
    expect(bufferConfigFromEnv({ TEE_SEED_ALLOCATED_BUDGET_MS: '100' }).seedBudgetMs).toBe(100);
    expect(bufferConfigFromEnv({ TEE_SEED_ALLOCATED_BUDGET_MS: '30000' }).seedBudgetMs).toBe(30_000);
    for (const value of ['', '0', '99', '30001', '2.5', 'soon']) {
      expect(() => bufferConfigFromEnv({ TEE_SEED_ALLOCATED_BUDGET_MS: value }))
        .toThrow('TEE_SEED_ALLOCATED_BUDGET_MS must be an integer between 100 and 30000');
    }
  });
});
