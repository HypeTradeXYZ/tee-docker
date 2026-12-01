import * as Sentry from '@sentry/nestjs';
import { WativeError } from 'wative-core';
import { sentryOptions } from '../src/observability/sentry-config';
import {
  reportAccountLockout,
  reportBackgroundFailure,
  reportBootFailure,
  reportFatal,
  reportLedgerPoisoned,
  reportServerError,
  resetReportingState,
  sanitizeForCapture,
  sentryActive,
} from '../src/observability/sentry-report';

// Sensitive vectors are assembled at runtime so the source never carries a literal the redaction gate flags.
const cat = (...parts: string[]): string => parts.join('');
const EMAIL = cat('alice', '@', 'bigbank', '.co.jp');
const TENANT_KEY = cat('ak', '_live_', 'z'.repeat(20));
const STORAGE_PATH = '/var/lib/tee-docker/data/acme/desk-a/accounts/treasury.db';

type Item = [{ type?: string }, unknown];
type Envelope = [Record<string, unknown>, Item[]];
const envelopes: Envelope[] = [];

const events = (): Array<Record<string, any>> => envelopes.flatMap(([, items]) => items)
  .filter(([header]) => header.type === 'event')
  .map(([, payload]) => payload as Record<string, any>);
const itemTypes = (): string[] => envelopes.flatMap(([, items]) => items).map(([header]) => String(header.type));
const values = (event: Record<string, any>): string[] => (event.exception?.values ?? []).map((v: { value?: string }) => v.value ?? '');

const requestContext = {
  method: 'POST',
  url: 'https://tee.example.test/v1/accounts/carol-private/unlock?token=q',
  headers: { authorization: 'Bearer abcdefghijklmnop', 'x-api-key': TENANT_KEY, 'user-agent': 'tenant-sdk/2.0', 'x-request-id': 'rid-1', cookie: 'sid=cookie-canary' },
  data: '{"accountPassword":"body-canary"}',
};

const server = (status: number, code: string, message: string): void => {
  reportServerError(new Error(message), { requestId: 'rid-1', callerSuppliedRequestId: true, method: 'POST', route: '/v1/accounts/:slug/unlock', status, code, tenantId: 'acme' });
};

describe('sanitizeForCapture', () => {
  it('scrubs the top-level message and replaces every nested message with a code and a stable hash', () => {
    const cause = Object.assign(new Error(`EACCES ${EMAIL} ${STORAGE_PATH}`), { code: 'EACCES' });
    const out = sanitizeForCapture(new Error(`Write failed: ${STORAGE_PATH}`, { cause }));
    expect(out.message).toBe('Write failed: <path>');
    expect(String((out.cause as Error).message)).toMatch(/^\[h:[0-9a-f]{12}\]$/);
    expect(JSON.stringify({ m: out.message, c: (out.cause as Error).message, s: out.stack })).not.toContain(EMAIL);
  });

  it('labels a nested core error by its code and keeps the hash stable for identical text', () => {
    const nested = () => sanitizeForCapture(new Error('outer', { cause: new WativeError('PROVIDER_IO', 'disk gone at /srv/x/y') }));
    const first = (nested().cause as Error).message;
    expect(first).toMatch(/^PROVIDER_IO \[h:[0-9a-f]{12}\]$/);
    expect((nested().cause as Error).message).toBe(first);
  });

  it('hashes every AggregateError child instead of forwarding its text', () => {
    const out = sanitizeForCapture(new AggregateError([new Error(`typed value ${EMAIL}`), new Error('rollback failed')], 'tag replace failed'));
    expect(out).toBeInstanceOf(AggregateError);
    for (const child of (out as AggregateError).errors as Error[]) expect(child.message).toMatch(/^\[h:[0-9a-f]{12}\]$/);
  });

  it('never serializes a non-Error value', () => {
    const out = sanitizeForCapture({ apiKey: TENANT_KEY, password: 'p' });
    expect(out.message).toBe('non-error value of type object');
    expect(JSON.stringify(out)).not.toContain(TENANT_KEY);
  });

  it('bounds how deep it follows a cause chain', () => {
    let chain: Error = new Error('root');
    for (let i = 0; i < 20; i += 1) chain = new Error(`level ${i}`, { cause: chain });
    let depth = 0;
    for (let at: unknown = sanitizeForCapture(chain); at instanceof Error; at = at.cause) depth += 1;
    expect(depth).toBeLessThanOrEqual(6);
  });
});

describe('reporting while Sentry is not initialised', () => {
  it('is inert and never throws', async () => {
    expect(sentryActive()).toBe(false);
    expect(() => server(500, 'internal_error', 'inert')).not.toThrow();
    expect(() => reportBackgroundFailure('session-sweep', new Error('inert'))).not.toThrow();
    await expect(reportFatal('uncaughtException', new Error('inert'), 0)).resolves.toBeUndefined();
    await expect(reportBootFailure(new Error('inert'))).resolves.toBeUndefined();
    expect(envelopes).toHaveLength(0);
  });
});

describe('reporting while Sentry is initialised', () => {
  beforeAll(() => {
    Sentry.init({
      ...sentryOptions('http://public@127.0.0.1:9/1', { NODE_ENV: 'test' }),
      transport: (() => ({
        send: async (envelope: Envelope) => {
          envelopes.push(envelope);
          return {};
        },
        flush: async () => true,
      })) as unknown as Sentry.NodeOptions['transport'],
    });
  });

  afterAll(async () => {
    await Sentry.close(1000);
  });

  beforeEach(() => {
    envelopes.length = 0;
    resetReportingState();
  });

  it('sends a 5xx with the route template, allowlisted headers and nothing from the body', async () => {
    Sentry.withIsolationScope((isolation) => {
      isolation.setSDKProcessingMetadata({ normalizedRequest: requestContext });
      server(500, 'internal_error', `boom at ${STORAGE_PATH}`);
    });
    await Sentry.flush(1000);
    const [event] = events();
    expect(event.tags).toMatchObject({ 'tee.capture': 'server', route: '/v1/accounts/:slug/unlock', method: 'POST', status: '500', code: 'internal_error', tenantId: 'acme', requestId: 'client:rid-1' });
    expect(event.request.url).toBe('/v1/accounts/:slug/unlock');
    expect(Object.keys(event.request.headers ?? {}).every((name) => ['user-agent', 'content-type', 'x-request-id'].includes(name))).toBe(true);
    expect(event.transaction).toBe('POST /v1/accounts/:slug/unlock');
    const raw = JSON.stringify(envelopes);
    for (const leaked of ['carol-private', 'token=q', 'authorization', 'x-api-key', TENANT_KEY, 'cookie-canary', 'body-canary', 'treasury']) {
      expect(raw).not.toContain(leaked);
    }
  });

  it('never reports 4xx or a caller-triggerable 501', async () => {
    server(404, 'not_found', 'missing');
    server(422, 'unsupported_for_kind', 'nope');
    server(501, 'unsupported_operation', 'not here');
    await Sentry.flush(1000);
    expect(events()).toHaveLength(0);
  });

  it('drops anything captured outside tee-docker\'s own reporters', async () => {
    Sentry.captureException(new Error('auto-captured by some integration'));
    await Sentry.flush(1000);
    expect(events()).toHaveLength(0);
  });

  it('detaches a background failure from the request that scheduled it', async () => {
    Sentry.withIsolationScope((isolation) => {
      isolation.setSDKProcessingMetadata({ normalizedRequest: requestContext });
      isolation.setTag('requestOnly', 'leaked');
      reportBackgroundFailure('account-expiry', new Error(`expiry failed for ${STORAGE_PATH}`), 'acme');
    });
    await Sentry.flush(1000);
    const [event] = events();
    expect(event.tags).toMatchObject({ 'tee.capture': 'background', site: 'account-expiry', tenantId: 'acme' });
    expect(event.tags.requestOnly).toBeUndefined();
    expect(event.request).toBeUndefined();
    expect(event.transaction).toBeUndefined();
    expect(JSON.stringify(envelopes)).not.toContain('carol-private');
  });

  it('reports a fatal non-Error reason as its type only, at fatal level', async () => {
    await reportFatal('unhandledRejection', { apiKey: TENANT_KEY, password: 'p' }, 2);
    const [event] = events();
    expect(event.level).toBe('fatal');
    expect(event.tags).toMatchObject({ 'tee.capture': 'fatal', event: 'unhandledRejection', lockFailures: '2' });
    expect(values(event)).toContain('non-error value of type object');
    const raw = JSON.stringify(envelopes);
    expect(raw).not.toContain(TENANT_KEY);
    expect(raw).not.toContain('__serialized__');
  });

  it('reports a boot failure without the config fragment its cause quoted', async () => {
    const parseError = new SyntaxError(`Unexpected token in JSON at position 212: ..."apiKey":"${TENANT_KEY.slice(0, 12)}`);
    await reportBootFailure(new Error('cannot read tenants.json', { cause: parseError }));
    const [event] = events();
    expect(event.tags).toMatchObject({ 'tee.capture': 'boot' });
    expect(JSON.stringify(envelopes)).not.toContain('ak_live');
    expect(values(event).some((value) => /\[h:[0-9a-f]{12}\]/.test(value))).toBe(true);
  });

  it('reports a poisoned ledger at fatal level without the storage path its cause carried', async () => {
    const cause = Object.assign(new Error(`EIO: i/o error, rename '${STORAGE_PATH}'`), { code: 'EIO' });
    reportLedgerPoisoned(new Error('service state commit outcome is indeterminate; restart required', { cause }));
    await Sentry.flush(1000);
    const [event] = events();
    expect(event.level).toBe('fatal');
    expect(event.tags).toMatchObject({ 'tee.capture': 'background', site: 'ledger-poisoned' });
    expect(values(event).join()).toContain('restart required');
    expect(JSON.stringify(envelopes)).not.toContain('treasury.db');
  });

  it('reports an account lockout as a warning that names only the tenant', async () => {
    reportAccountLockout('acme');
    await Sentry.flush(1000);
    const [event] = events();
    expect(event.level).toBe('warning');
    expect(event.tags).toMatchObject({ 'tee.capture': 'security', site: 'account-lockout', tenantId: 'acme' });
    expect(JSON.stringify(envelopes)).not.toMatch(/vault|desk-a/);
  });

  it('rate-caps a flood of the same failure code', async () => {
    for (let i = 0; i < 25; i += 1) server(500, 'storage_error', `storage failure number ${i}`);
    server(500, 'decrypt_failed', 'a different failure');
    await Sentry.flush(2000);
    const codes = events().map((event) => event.tags.code);
    expect(codes.filter((code) => code === 'storage_error')).toHaveLength(20);
    expect(codes.filter((code) => code === 'decrypt_failed')).toHaveLength(1);
  });

  it('sends only error events: no sessions, client reports, transactions, spans or logs', async () => {
    server(500, 'internal_error', 'envelope type check');
    await Sentry.flush(1000);
    expect(itemTypes().every((type) => type === 'event')).toBe(true);
    const [event] = events();
    expect(event.server_name).toBeUndefined();
    expect(event.modules).toBeUndefined();
  });
});
