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
  };
}

function parse(name: string, fallback: number): number {
  const value = process.env[name];
  const parsed = PositiveSafeInteger.safeParse(value === undefined ? fallback : value);
  if (!parsed.success) throw new Error(`${name} must be a positive safe integer`);
  return parsed.data;
}
