import { userInfo } from 'node:os';
import type { Breadcrumb, ErrorEvent } from '@sentry/nestjs';
import { scrubBreadcrumb, scrubEvent, scrubText, scrubValue } from '../src/observability/sentry-scrub';

// Every sensitive vector is assembled at runtime so the source never carries a literal the redaction gate flags.
const cat = (...parts: string[]): string => parts.join('');
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const base58 = (length: number): string => Array.from({ length }, (_, i) => BASE58[(i * 7 + 3) % BASE58.length]).join('');

const MNEMONIC = ['legal', 'winner', 'thank', 'year', 'wave', 'sausage', 'worth', 'useful', 'legal', 'winner', 'thank', 'yellow'].join(' ');
const PEM = cat('-----BEGIN ', 'PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7\n-----END ', 'PRIVATE KEY-----');
const JWT = [cat('ey', 'JhbGciOiJIUzI1NiJ9'), cat('ey', 'JzdWIiOiJjYW5hcnkifQ'), 'c2lnbmF0dXJlLWNhbmFyeQ'].join('.');
const EMAIL = cat('alice', '@', 'bigbank', '.co.jp');
const SAFE_EMAIL = cat('ops', '@', 'example', '.com');
const DSN = cat('https://', 'deadbeef'.repeat(4), '@', 'o1.ingest.us.', 'sentry.io/42');
const DB_URI = cat('postgres', '://', 'admin:hunter2', '@db.internal:5432/app');
const AWS_KEY = cat('AK', 'IA', 'Q'.repeat(16));
const GITHUB_TOKEN = cat('gh', 'p_', 'x'.repeat(36));
const OPENAI_KEY = cat('sk', '-', 'A'.repeat(24));
const TENANT_KEY = cat('ak', '_live_', 'z'.repeat(20));
const EVM_KEY = 'ab'.repeat(32);
const SVM_SECRET = base58(88);
const SVM_PUBLIC = base58(44);
const KEY_BYTES = JSON.stringify(Array.from({ length: 64 }, (_, i) => (i * 7) % 256));
const X25519 = cat('x25519', ':', 'Q'.repeat(43), '=');
const STORAGE_PATH = '/var/lib/tee-docker/data/acme/desk-a/accounts/treasury.db';
const UUID = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';

describe('scrubText', () => {
  it.each([
    ['a 12-word mnemonic', `phrase: ${MNEMONIC} (end)`, 'sausage'],
    ['an UPPERCASE mnemonic split across odd whitespace', `"${MNEMONIC.toUpperCase().split(' ').join(' \n  ')}"`, 'SAUSAGE'],
    ['a comma-separated mnemonic', MNEMONIC.split(' ').join(','), 'sausage'],
    ['a partial mnemonic of six words', 'got legal winner thank year wave sausage here', 'sausage'],
    ['a PEM private key', `key=${PEM}`, 'MIIBVQIB'],
    ['a JWT', `token ${JWT} rejected`, 'c2lnbmF0dXJl'],
    ['a Bearer header value', 'Authorization: Bearer abcdefghijklmnop', 'abcdefghijklmnop'],
    ['a non-allowlisted email', `owner ${EMAIL}`, EMAIL],
    ['a Sentry DSN', `dsn ${DSN}`, 'deadbeef'],
    ['database credentials', `connect ${DB_URI}`, 'hunter2'],
    ['an AWS key', AWS_KEY, AWS_KEY],
    ['a GitHub token', GITHUB_TOKEN, GITHUB_TOKEN],
    ['an OpenAI-style key', OPENAI_KEY, OPENAI_KEY],
    ['a tenant API key', `x-api-key ${TENANT_KEY}`, TENANT_KEY],
    ['a 0x EVM private key', `pk 0x${EVM_KEY}`, EVM_KEY],
    ['an EVM private key without 0x', `pk ${EVM_KEY}`, EVM_KEY],
    ['an uppercase hex key', EVM_KEY.toUpperCase(), EVM_KEY.toUpperCase()],
    ['a base58 Solana secret key', `secret ${SVM_SECRET}`, SVM_SECRET],
    ['a base58 Solana public key', `addr ${SVM_PUBLIC}`, SVM_PUBLIC],
    ['a 64-byte key array', `kp ${KEY_BYTES}`, KEY_BYTES],
    ['an x25519 inquiry key', `seal to ${X25519}`, X25519],
    ['an absolute storage path with slugs', `Write failed (permission): ${STORAGE_PATH}`, 'treasury'],
  ])('masks %s', (_label, input, secret) => {
    expect(scrubText(input)).not.toContain(secret);
  });

  it('keeps a UUID correlatable by its first segment only', () => {
    expect(scrubText(`close failed for session ${UUID}`)).toBe('close failed for session <uuid:f47ac10b>');
  });

  it('keeps allowlisted emails and ordinary diagnostics intact', () => {
    expect(scrubText(`contact ${SAFE_EMAIL}`)).toBe(`contact ${SAFE_EMAIL}`);
    expect(scrubText('displayName must normalize to 3–64 characters and produce an account slug'))
      .toBe('displayName must normalize to 3–64 characters and produce an account slug');
  });

  it('does not treat a run of five wordlist words as a mnemonic', () => {
    expect(scrubText('able about above absent absorb')).toBe('able about above absent absorb');
  });

  it('leaves route templates alone when path masking is off', () => {
    expect(scrubText('/v1/accounts/:slug/export', { paths: false })).toBe('/v1/accounts/:slug/export');
  });

  it('masks the running username wherever it appears', () => {
    const name = userInfo().username;
    if (name.length < 3 || ['root', 'node', 'app', 'nobody', 'www-data', 'daemon'].includes(name)) return;
    expect(scrubText(`opened by ${name} today`)).not.toContain(name);
  });

  it('bounds the work done on hostile input', () => {
    const hostile = `${'['.repeat(5000)}${'1,'.repeat(20_000)}${'a '.repeat(20_000)}`;
    const started = performance.now();
    const out = scrubText(hostile);
    expect(performance.now() - started).toBeLessThan(500);
    expect(out.endsWith('…[truncated]')).toBe(true);
  });
});

describe('scrubValue', () => {
  it('redacts values under sensitive keys at any depth, case- and style-insensitively', () => {
    const out = scrubValue({
      password: 'p', accountPassword: 'p', apiKey: 'k', 'x-api-key': 'k', private_key: 'k', privateKey: 'k',
      mnemonic: 'm', secretHash: 'h', serverKey: 'k', inquiryKey: 'k', sk: 'k', pk: 'k', nested: { deeper: { authToken: 't' } },
      harmless: 'kept',
    }) as Record<string, unknown>;
    for (const key of ['password', 'accountPassword', 'apiKey', 'x-api-key', 'private_key', 'privateKey', 'mnemonic', 'secretHash', 'serverKey', 'inquiryKey', 'sk', 'pk']) {
      expect(out[key]).toBe('<redacted>');
    }
    expect((out.nested as { deeper: { authToken: string } }).deeper.authToken).toBe('<redacted>');
    expect(out.harmless).toBe('kept');
  });

  it('stops at the node budget instead of walking an unbounded graph', () => {
    const wide = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, 'v']));
    const out = JSON.stringify(scrubValue(wide));
    expect(out).toContain('[truncated]');
  });
});

describe('scrubEvent', () => {
  const serverEvent = (): ErrorEvent => ({
    type: undefined,
    tags: { 'tee.capture': 'server', route: '/v1/accounts/:slug/unlock', method: 'POST', status: '500', code: 'internal_error', tenantId: 'acme', requestId: 'r-1', other: `leak ${EMAIL}` },
    request: {
      url: 'https://tee.example.test/v1/accounts/carol-private/unlock?token=q',
      headers: { authorization: `Bearer ${JWT}`, 'x-api-key': TENANT_KEY, 'user-agent': 'tenant-sdk/2.0', 'x-request-id': 'r-1', 'x-user-agent-override': 'x' },
      data: { password: 'p' },
    },
    transaction: 'POST /v1/accounts/carol-private/unlock',
    user: { ip_address: '203.0.113.7' },
    server_name: 'build-host',
    modules: { 'wative-core': '2.5.7' },
    extra: { __serialized__: { apiKey: TENANT_KEY } },
    exception: {
      values: [{
        type: 'Error',
        value: `Write failed: ${STORAGE_PATH}`,
        stacktrace: { frames: [{ filename: '/app/dist/session/accounts.service.js', abs_path: '/app/dist/session/accounts.service.js', vars: { secret: 's' }, context_line: 'secret', pre_context: ['a'], post_context: ['b'] }] },
      }],
    },
    breadcrumbs: [
      { category: 'console', message: `log ${MNEMONIC}` },
      { category: 'http', data: { url: 'https://rpc.example.test/path?key=1', method: 'GET', status_code: 200, body: 'x' } },
    ],
  });

  it('drops any event tee-docker did not capture itself', () => {
    expect(scrubEvent({ type: undefined, message: 'auto-captured' })).toBeNull();
  });

  it('rebuilds a server event from the route template and an exact header allowlist', () => {
    const event = scrubEvent(serverEvent());
    expect(event).not.toBeNull();
    const out = JSON.stringify(event);
    expect(event?.request).toEqual({ method: 'POST', url: '/v1/accounts/:slug/unlock', headers: { 'user-agent': 'tenant-sdk/2.0', 'x-request-id': 'r-1' } });
    expect(event?.transaction).toBe('POST /v1/accounts/:slug/unlock');
    for (const leaked of ['carol-private', 'authorization', 'x-api-key', 'x-user-agent-override', TENANT_KEY, '203.0.113.7', 'build-host', '__serialized__', 'wative-core', 'sausage', 'treasury', 'rpc.example.test/path', EMAIL]) {
      expect(out).not.toContain(leaked);
    }
    expect(event?.tags).toMatchObject({ tenantId: 'acme', requestId: 'r-1', route: '/v1/accounts/:slug/unlock' });
    expect(event?.exception?.values?.[0]?.stacktrace?.frames?.[0]).toEqual({ filename: 'app:///dist/session/accounts.service.js', abs_path: 'app:///dist/session/accounts.service.js' });
    expect(event?.breadcrumbs).toEqual([{ category: 'http', message: undefined, data: { url: 'https://rpc.example.test', method: 'GET', status_code: 200 } }]);
  });

  it('strips request context from background, fatal and boot captures', () => {
    for (const capture of ['background', 'fatal', 'boot']) {
      const source = serverEvent();
      source.tags = { 'tee.capture': capture, site: 'session-destroy' };
      const event = scrubEvent(source);
      expect(event?.request).toBeUndefined();
      expect(event?.transaction).toBeUndefined();
    }
  });

  it('drops a server event that has no route template rather than sending the raw path', () => {
    const source = serverEvent();
    delete (source.tags as Record<string, unknown>).route;
    const event = scrubEvent(source);
    expect(event?.request).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain('carol-private');
  });

  it('fails closed when scrubbing itself throws', () => {
    const hostile = { type: undefined, tags: { 'tee.capture': 'server' }, get exception(): never { throw new Error('getter'); } } as unknown as ErrorEvent;
    expect(scrubEvent(hostile)).toBeNull();
  });
});

describe('scrubBreadcrumb', () => {
  it('never forwards console output', () => {
    expect(scrubBreadcrumb({ category: 'console', message: 'anything' })).toBeNull();
  });

  it('keeps only the origin of an outgoing request URL', () => {
    const crumb = scrubBreadcrumb({ category: 'fetch', data: { url: 'https://api.example.test/v1/x?secret=1', method: 'POST', status_code: 500 } }) as Breadcrumb;
    expect(crumb.data).toEqual({ url: 'https://api.example.test', method: 'POST', status_code: 500 });
  });

  it('scrubs the message of any other breadcrumb', () => {
    const crumb = scrubBreadcrumb({ category: 'custom', message: `seen ${EMAIL}` }) as Breadcrumb;
    expect(crumb.message).not.toContain(EMAIL);
  });
});
