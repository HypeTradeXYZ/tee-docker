import { chmodSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import * as Sentry from '@sentry/nestjs';
import request from 'supertest';
import type * as HarnessModule from './harness/boot';

// End to end: the real app, the real SDK and a real HTTP transport into a local fake ingest; canaries must never arrive.
const cat = (...parts: string[]): string => parts.join('');
const WS_SLUG = 'desk-canary';
const WS_PASSWORD = cat('Canary-Wsp-', 'Passw0rd!-7731');
const MNEMONIC = ['legal', 'winner', 'thank', 'year', 'wave', 'sausage', 'worth', 'useful', 'legal', 'winner', 'thank', 'yellow'].join(' ');
const COOKIE_CANARY = 'cookie-canary-5521';
const QUERY_CANARY = 'query-canary-8812';
const HEADER_CANARY = 'header-canary-4410';
const FORWARDED_IP = '203.0.113.77';
const DISPLAY_NAME = 'canary display name';

const runningAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe('error reporting egress', () => {
  let ingest: Server;
  const bodies: string[] = [];
  let harness: HarnessModule.Harness;
  let harnessModule: typeof HarnessModule;

  beforeAll(async () => {
    ingest = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        bodies.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => ingest.listen(0, '127.0.0.1', resolve));
    const { port } = ingest.address() as AddressInfo;

    const { configureSentry } = require('../src/observability/sentry-config') as typeof import('../src/observability/sentry-config');
    expect(configureSentry({ ...process.env, SENTRY_DSN: `http://publickey@127.0.0.1:${port}/7`, SENTRY_ENVIRONMENT: 'test' }).enabled).toBe(true);

    harnessModule = require('./harness/boot') as typeof HarnessModule;
    harness = await harnessModule.boot();
  });

  afterAll(async () => {
    await harness?.close();
    await Sentry.close(2000);
    await new Promise<void>((resolve) => ingest.close(() => resolve()));
  });

  const http = () => request(harness.app.getHttpServer());

  (runningAsRoot ? it.skip : it)('sends a scrubbed 5xx event and none of the request\'s secrets', async () => {
    await http().post('/v1/workspaces').set(harnessModule.authHeaders()).send({ slug: WS_SLUG, password: WS_PASSWORD }).expect(201);
    const token = (await http().post('/v1/auth/token').set(harnessModule.authHeaders())
      .send({ workspace: WS_SLUG, password: WS_PASSWORD }).expect(201)).body.token as string;

    const stateDir = join(harness.baseDir, 'state');
    chmodSync(stateDir, 0o500);
    try {
      await http()
        .post(`/v1/accounts?token=${QUERY_CANARY}`)
        .set({
          authorization: `Bearer ${token}`,
          'x-api-key': harnessModule.TEST_API_KEY,
          'x-api-secret': harnessModule.TEST_API_SECRET,
          'x-forwarded-for': FORWARDED_IP,
          cookie: `sid=${COOKIE_CANARY}`,
          'x-canary-header': HEADER_CANARY,
          'x-request-id': 'rid-canary-0001',
          'user-agent': 'canary-sdk/1.0',
        })
        .send({ displayName: DISPLAY_NAME, kind: 'HD', secret: MNEMONIC })
        .expect(500);
    } finally {
      chmodSync(stateDir, 0o700);
    }

    await Sentry.flush(5000);
    const raw = bodies.join('\n');
    const lines = raw.split('\n').filter(Boolean).map((line) => {
      try {
        return JSON.parse(line) as Record<string, any>;
      } catch {
        return {};
      }
    });
    const events = lines.filter((line) => line.tags?.['tee.capture'] !== undefined);
    const itemTypes = lines.map((line) => line.type).filter((type): type is string => typeof type === 'string');

    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event.tags).toMatchObject({ 'tee.capture': 'server', method: 'POST', status: '500', code: 'internal_error', tenantId: 'acme', requestId: 'client:rid-canary-0001' });
    expect(event.tags.route).toMatch(/^\/v1\/accounts\/?$/);
    expect(event.request.url).toBe(event.tags.route);
    expect(event.transaction).toBe(`POST ${event.tags.route}`);
    expect(Object.keys(event.request.headers ?? {}).every((name) => ['user-agent', 'content-type', 'x-request-id'].includes(name))).toBe(true);
    expect(event.server_name).toBeUndefined();
    expect(itemTypes.every((type) => type === 'event')).toBe(true);

    for (const canary of [
      MNEMONIC.split(' ').slice(0, 3).join(' '), WS_PASSWORD, token, harnessModule.TEST_API_KEY, harnessModule.TEST_API_SECRET,
      FORWARDED_IP, COOKIE_CANARY, QUERY_CANARY, HEADER_CANARY, DISPLAY_NAME, WS_SLUG, harness.baseDir,
      'authorization', 'x-api-key', 'x-api-secret', 'x-forwarded-for', 'x-canary-header', 'cookie',
    ]) {
      expect(raw).not.toContain(canary);
    }
  });
});
