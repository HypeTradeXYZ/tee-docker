import { getHeapStatistics } from 'node:v8';
import { z } from 'zod';

export const SESSION_CAPACITY = Symbol('SESSION_CAPACITY');

/** Durable API keys one wallet (or one account, for account-scoped keys) may hold before its least-recently-used key is evicted. */
export const DEFAULT_API_KEYS_PER_WALLET = 4;

/** A workspace's request queue: at most this many waiting, each for at most this long, before a fast 503. */
export const DEFAULT_MAX_QUEUED_REQUESTS = 32;
export const DEFAULT_REQUEST_QUEUE_WAIT_MS = 10_000;

/** leasesPerWorkspace caps workspace tokens only; durable API keys are budgeted per wallet instead. */
export interface SessionCapacity {
  readonly process: number;
  readonly leasesPerWorkspace: number;
  readonly apiKeysPerWallet?: number;
  readonly maxQueuedRequests?: number;
  readonly requestQueueWaitMs?: number;
  readonly memory?: MemoryBudget;
}

/** What open workspaces may hold resident: one open handle and each of its wallets, as measured on core 2.5.7 after a first sign or unlock. */
export interface MemoryBudget {
  readonly budgetBytes: number;
  readonly perWorkspaceBytes: number;
  readonly perWalletBytes: number;
}

const MIB = 1024 * 1024;
const WORKSPACE_RESIDENT_BYTES = 4 * MIB;
const WALLET_RESIDENT_BYTES = 5 * 1024;
const DEFAULT_SEMI_SPACE_MIB = 64;
const DEFAULT_HEAP_BUDGET_RATIO = 0.75;

/** The budget is a share of V8's old-generation ceiling, which is heap_size_limit minus three semi-spaces, not heap_size_limit itself. */
export function memoryBudgetFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  heapSizeLimit: number = getHeapStatistics().heap_size_limit,
  execArgv: readonly string[] = process.execArgv,
): MemoryBudget {
  const flags = [...execArgv, ...(env.NODE_OPTIONS ?? '').split(/\s+/)];
  const semiSpace = flags.map((flag) => /^--max-semi-space-size=(\d+)$/.exec(flag)?.[1]).find((value) => value !== undefined);
  const ceiling = Math.max(0, heapSizeLimit - 3 * (semiSpace !== undefined ? Number(semiSpace) : DEFAULT_SEMI_SPACE_MIB) * MIB);
  let budgetBytes: number;
  if (env.TEE_HEAP_BUDGET_BYTES !== undefined) {
    const bytes = PositiveSafeInteger.safeParse(env.TEE_HEAP_BUDGET_BYTES);
    if (!bytes.success) throw new Error('TEE_HEAP_BUDGET_BYTES must be a positive safe integer');
    budgetBytes = bytes.data;
  } else {
    const ratio = z.coerce.number().gt(0).lte(1).safeParse(env.TEE_HEAP_BUDGET_RATIO ?? DEFAULT_HEAP_BUDGET_RATIO);
    if (!ratio.success) throw new Error('TEE_HEAP_BUDGET_RATIO must be a number above 0 and at most 1');
    budgetBytes = Math.floor(ratio.data * ceiling);
  }
  return { budgetBytes, perWorkspaceBytes: WORKSPACE_RESIDENT_BYTES, perWalletBytes: WALLET_RESIDENT_BYTES };
}

/** Whether memory is tight enough that a new durable key should evict the workspace's least-recently-used key instead of growing. */
export interface DurablePressure {
  underPressure(): boolean;
}

export const DURABLE_PRESSURE = Symbol('DURABLE_PRESSURE');
export const noDurablePressure: DurablePressure = { underPressure: () => false };

const PositiveSafeInteger = z.coerce.number().int().positive().safe();

export function sessionCapacityFromEnv(): SessionCapacity {
  return {
    process: parse('TEE_MAX_UNLOCKED_WORKSPACES', 32),
    leasesPerWorkspace: parse('TEE_MAX_TOKEN_LEASES_PER_WORKSPACE', 64),
    apiKeysPerWallet: parse('TEE_MAX_API_KEYS_PER_WALLET', DEFAULT_API_KEYS_PER_WALLET),
    maxQueuedRequests: parse('TEE_MAX_QUEUED_REQUESTS_PER_WORKSPACE', DEFAULT_MAX_QUEUED_REQUESTS),
    requestQueueWaitMs: parse('TEE_REQUEST_QUEUE_WAIT_MS', DEFAULT_REQUEST_QUEUE_WAIT_MS),
    memory: memoryBudgetFromEnv(),
  };
}

function parse(name: string, fallback: number): number {
  const value = process.env[name];
  const parsed = PositiveSafeInteger.safeParse(value === undefined ? fallback : value);
  if (!parsed.success) throw new Error(`${name} must be a positive safe integer`);
  return parsed.data;
}
