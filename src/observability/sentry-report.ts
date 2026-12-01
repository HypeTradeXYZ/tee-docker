// The only path from tee-docker into Sentry: every entry point is total, rate-capped, and a no-op while Sentry is off.
import { createHmac, randomBytes } from 'node:crypto';
import * as Sentry from '@sentry/nestjs';
import { WativeError } from 'wative-core';
import { reviewedMessageOrUndefined } from '../common/reviewed-message';
import { TeeError } from '../common/tee-error';
import { CAPTURE_TAG, scrubText } from './sentry-scrub';

const NESTED_DEPTH = 5;
const NESTED_CHILDREN = 16;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_KEY = 20;
const RATE_MAX_KEYS = 256;
const FLUSH_MS = 2_000;

const rateBuckets = new Map<string, number[]>();
let hashKey: Buffer | undefined;

export interface ServerErrorContext {
  readonly requestId: string;
  readonly callerSuppliedRequestId: boolean;
  readonly method: string;
  readonly route?: string;
  readonly status: number;
  readonly code: string;
  readonly tenantId?: string;
}

/** True only when Sentry.init ran with a valid DSN in this process. */
export function sentryActive(): boolean {
  try {
    return Sentry.getClient() !== undefined && Sentry.isEnabled();
  } catch {
    return false;
  }
}

function admit(key: string, now = Date.now()): boolean {
  const recent = (rateBuckets.get(key) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_PER_KEY) {
    rateBuckets.set(key, recent);
    return false;
  }
  if (!rateBuckets.has(key) && rateBuckets.size >= RATE_MAX_KEYS) {
    const oldest = rateBuckets.keys().next().value;
    if (oldest !== undefined) rateBuckets.delete(oldest);
  }
  recent.push(now);
  rateBuckets.set(key, recent);
  return true;
}

function causeHash(text: string): string {
  if (!hashKey) {
    const configured = process.env.TEE_SECRET_HMAC_KEY;
    const root = configured && /^[0-9a-fA-F]{32,}$/.test(configured) ? Buffer.from(configured, 'hex') : randomBytes(32);
    hashKey = createHmac('sha256', root).update('tee-docker:sentry-cause-hash').digest();
  }
  return createHmac('sha256', hashKey).update(text).digest('hex').slice(0, 12);
}

function safeName(value: unknown): string {
  try {
    const name = value instanceof Error ? value.name : undefined;
    return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'Error';
  } catch {
    return 'Error';
  }
}

function codeOf(value: unknown): string | undefined {
  try {
    if (value instanceof WativeError || value instanceof TeeError) {
      return typeof value.code === 'string' ? value.code : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function rawText(value: unknown): string {
  try {
    if (value instanceof Error) return `${value.name}: ${value.message}`;
    return typeof value === 'string' ? value : `non-error value of type ${typeof value}`;
  } catch {
    return 'uninspectable value';
  }
}

function withStack(error: Error, source: unknown, headline: string): Error {
  try {
    const stack = source instanceof Error && typeof source.stack === 'string' ? source.stack : undefined;
    if (stack) {
      const frames = stack.split('\n').filter((line) => /^\s+at\s/.test(line));
      error.stack = [headline, ...frames].join('\n');
    }
  } catch {
    error.stack = headline;
  }
  return error;
}

function childErrors(value: unknown): unknown[] {
  try {
    return value instanceof AggregateError && Array.isArray(value.errors) ? value.errors.slice(0, NESTED_CHILDREN) : [];
  } catch {
    return [];
  }
}

function causeOf(value: unknown): unknown {
  try {
    return value instanceof Error ? value.cause : undefined;
  } catch {
    return undefined;
  }
}

function assemble(name: string, message: string, source: unknown, children: Error[], cause: Error | undefined): Error {
  const error = children.length > 0 ? new AggregateError(children, message) : new Error(message);
  error.name = name;
  if (cause) error.cause = cause;
  return withStack(error, source, `${name}: ${message}`);
}

function nestedSummary(value: unknown, depth: number): Error {
  const name = safeName(value);
  const code = codeOf(value);
  let reviewed: string | undefined;
  try {
    reviewed = value instanceof WativeError || value instanceof TeeError ? reviewedMessageOrUndefined(value) : undefined;
  } catch {
    reviewed = undefined;
  }
  const label = [code, reviewed].filter((part): part is string => typeof part === 'string' && part.length > 0).join(': ');
  const message = `${label ? `${label} ` : ''}[h:${causeHash(rawText(value))}]`;
  const deeper = depth < NESTED_DEPTH;
  const children = deeper ? childErrors(value).map((child) => nestedSummary(child, depth + 1)) : [];
  const cause = deeper && causeOf(value) !== undefined ? nestedSummary(causeOf(value), depth + 1) : undefined;
  return assemble(name, message, value, children, cause);
}

/** Rebuild any thrown value as a fresh Error: scrubbed top-level message, hashed causes, never the original object. */
export function sanitizeForCapture(value: unknown): Error {
  const name = safeName(value);
  let message: string;
  try {
    message = value instanceof Error ? scrubText(value.message) : typeof value === 'string' ? scrubText(value) : `non-error value of type ${typeof value}`;
  } catch {
    message = 'uninspectable value';
  }
  const children = childErrors(value).map((child) => nestedSummary(child, 1));
  const cause = causeOf(value) !== undefined ? nestedSummary(causeOf(value), 1) : undefined;
  return assemble(name, message, value, children, cause);
}

function freshScope(): Sentry.Scope {
  const scope = new Sentry.Scope();
  scope.setClient(Sentry.getClient());
  return scope;
}

function captureIsolated(tags: Record<string, string>, error: Error, level: 'error' | 'fatal', handled: boolean, mechanism: string): void {
  Sentry.withIsolationScope(freshScope(), () => {
    Sentry.withScope(freshScope(), (scope) => {
      scope.setTags(tags);
      scope.setLevel(level);
      Sentry.captureException(error, { mechanism: { handled, type: mechanism } });
    });
  });
}

/** Report a 5xx rendered by the ErrorFilter (never 501 or service_busy, which callers can trigger at will). */
export function reportServerError(exception: unknown, context: ServerErrorContext): void {
  try {
    if (!sentryActive() || context.status < 500 || context.status === 501 || context.code === 'service_busy') return;
    if (!admit(`server:${context.code}`)) return;
    const requestId = context.callerSuppliedRequestId ? `client:${scrubText(context.requestId)}` : context.requestId;
    Sentry.withScope((scope) => {
      scope.setTags({
        [CAPTURE_TAG]: 'server',
        requestId,
        method: context.method,
        status: String(context.status),
        code: context.code,
        ...(context.route !== undefined ? { route: context.route } : {}),
        ...(context.tenantId !== undefined ? { tenantId: context.tenantId } : {}),
      });
      Sentry.captureException(sanitizeForCapture(exception), { mechanism: { handled: true, type: 'tee.error-filter' } });
    });
  } catch {
    return;
  }
}

/** Report a custody-relevant failure that happened off the request path, detached from whichever request started it. */
export function reportBackgroundFailure(site: string, failure: unknown, tenantId?: string): void {
  try {
    if (!sentryActive() || !admit(`background:${site}`)) return;
    captureIsolated(
      { [CAPTURE_TAG]: 'background', site, ...(tenantId !== undefined ? { tenantId } : {}) },
      sanitizeForCapture(failure),
      'error',
      true,
      'tee.background',
    );
  } catch {
    return;
  }
}

/** Report a process-fatal event; call only after decrypted handles are locked, since it waits on the network. */
export async function reportFatal(event: string, reason: unknown, lockFailures: number): Promise<void> {
  try {
    if (!sentryActive()) return;
    captureIsolated(
      { [CAPTURE_TAG]: 'fatal', event, lockFailures: String(lockFailures) },
      sanitizeForCapture(reason),
      'fatal',
      false,
      `tee.${event}`,
    );
    await Sentry.flush(FLUSH_MS);
  } catch {
    return;
  }
}

/** Alert, at fatal level, that the quota ledger can no longer commit; the process deliberately stays up, so this is the signal a human must act on. */
export function reportLedgerPoisoned(failure: unknown): void {
  try {
    if (!sentryActive()) return;
    captureIsolated({ [CAPTURE_TAG]: 'background', site: 'ledger-poisoned' }, sanitizeForCapture(failure), 'fatal', true, 'tee.ledger');
  } catch {
    return;
  }
}

/** Report a Cold Vault account locked out after repeated wrong passwords: the tenant only, never a slug or the attempt. */
export function reportAccountLockout(tenantId: string): void {
  try {
    if (!sentryActive() || !admit('security:account-lockout')) return;
    Sentry.withIsolationScope(freshScope(), () => {
      Sentry.withScope(freshScope(), (scope) => {
        scope.setTags({ [CAPTURE_TAG]: 'security', site: 'account-lockout', tenantId });
        scope.setLevel('warning');
        Sentry.captureMessage('an account was locked out after repeated wrong passwords');
      });
    });
  } catch {
    return;
  }
}

/** Report a refused boot; the ledger lock is released first, so this only costs exit latency. */
export async function reportBootFailure(failure: unknown): Promise<void> {
  try {
    if (!sentryActive()) return;
    captureIsolated({ [CAPTURE_TAG]: 'boot' }, sanitizeForCapture(failure), 'fatal', false, 'tee.boot');
    await Sentry.flush(FLUSH_MS);
  } catch {
    return;
  }
}

/** Drain queued reports before the process exits; bounded, and never throws. */
export async function flushReports(timeoutMs = FLUSH_MS): Promise<void> {
  try {
    if (sentryActive()) await Sentry.flush(timeoutMs);
  } catch {
    return;
  }
}

/** Test seam: forget rate-limit history and the derived hash key. */
export function resetReportingState(): void {
  rateBuckets.clear();
  hashKey = undefined;
}
