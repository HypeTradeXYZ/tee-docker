import { z } from 'zod';

/** Injection token + env parsing for buffer mode's dials. */
export const BUFFER_CONFIG = Symbol('tee-docker:buffer-config');

export interface BufferConfig {
  /** True once BUFFER_SIZE > 0. Off means today's derive-on-demand behavior. */
  readonly enabled: boolean;
  /** Wallets derived per async replenish. */
  readonly batchSize: number;
  /** Replenish fires when the unallocated buffer drops below this. */
  readonly lowWatermark: number;
  readonly seedBudgetMs: number;
}

const MAX_BATCH = 500; // matches the per-call derive ceiling core is asked to honor
const DEFAULT_SEED_BUDGET_MS = 5_000;
const MIN_SEED_BUDGET_MS = 100;
const MAX_SEED_BUDGET_MS = 30_000;
const SeedBudgetMs = z.coerce.number().int().min(MIN_SEED_BUDGET_MS).max(MAX_SEED_BUDGET_MS);

/** BUFFER_SIZE is clamped: an operator typo cannot ask core to derive unbounded. */
export function bufferConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BufferConfig {
  const raw = Number(env.BUFFER_SIZE);
  const size = Number.isInteger(raw) && raw > 0 ? Math.min(raw, MAX_BATCH) : 0;
  const budget = SeedBudgetMs.safeParse(env.TEE_SEED_ALLOCATED_BUDGET_MS ?? DEFAULT_SEED_BUDGET_MS);
  if (!budget.success) {
    throw new Error(
      `TEE_SEED_ALLOCATED_BUDGET_MS must be an integer between ${MIN_SEED_BUDGET_MS} and ${MAX_SEED_BUDGET_MS}`,
    );
  }
  return {
    enabled: size > 0,
    batchSize: size,
    lowWatermark: size > 0 ? Math.max(1, Math.floor(size / 2)) : 0,
    seedBudgetMs: budget.data,
  };
}
