import { Account } from 'wative-core';
import request from 'supertest';
import {
  authHeaders,
  boot,
  DEFAULT_TENANT,
  type Harness,
} from '../harness/boot';

const PASSWORD = 'Workspace-Passw0rd!x';
const privateKey = (digit: string) => `0x${digit.repeat(64)}`;

async function listeningHarness(maxWallets: number): Promise<{
  harness: Harness;
  http: ReturnType<typeof request>;
}> {
  const harness = await boot({
    tenants: [
      {
        ...DEFAULT_TENANT,
        limits: { ...DEFAULT_TENANT.limits, maxWallets },
      },
    ],
  });
  await harness.app.listen(0, '127.0.0.1');
  return { harness, http: request(harness.app.getHttpServer()) };
}

async function createWorkspace(http: ReturnType<typeof request>, slug: string): Promise<void> {
  await http
    .post('/v1/workspaces')
    .set(authHeaders())
    .send({ slug, password: PASSWORD })
    .expect(201);
}

async function mint(http: ReturnType<typeof request>, workspace: string): Promise<string> {
  const result = await http
    .post('/v1/auth/token')
    .set(authHeaders())
    .send({ workspace, password: PASSWORD })
    .expect(201);
  return result.body.token as string;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('wave-3 account quota', () => {
  let zero: Harness;

  afterAll(async () => zero?.close());

  it('rejects generated HD and valid PK accounts before core when maxWallets is zero', async () => {
    const started = await listeningHarness(0);
    zero = started.harness;
    await createWorkspace(started.http, 'desk-zero');
    const token = await mint(started.http, 'desk-zero');

    for (const body of [
      { displayName: 'Generated', kind: 'HD' },
      { displayName: 'Imported', kind: 'PK', secret: privateKey('1') },
    ]) {
      const denied = await started.http
        .post('/v1/accounts')
        .set(bearer(token))
        .send(body);
      expect(denied.status).toBe(409);
      expect(denied.body.error.code).toBe('quota_wallets_exceeded');
    }
    const quota = await started.http.get('/v1/quota').set(authHeaders()).expect(200);
    expect(quota.body.wallets).toEqual({ used: 0, limit: 0 });
    const accounts = await started.http.get('/v1/accounts').set(bearer(token)).expect(200);
    expect(accounts.body.accounts).toEqual([]);
  });
});

describe('wave-3 cross-workspace account admission', () => {
  let harness: Harness;

  afterAll(async () => harness?.close());

  it('admits exactly one account creation for the tenant final wallet slot', async () => {
    const started = await listeningHarness(1);
    harness = started.harness;
    await Promise.all([
      createWorkspace(started.http, 'desk-a'),
      createWorkspace(started.http, 'desk-b'),
    ]);
    const [a, b] = await Promise.all([mint(started.http, 'desk-a'), mint(started.http, 'desk-b')]);

    const results = await Promise.all([
      started.http
        .post('/v1/accounts')
        .set(bearer(a))
        .send({ displayName: 'Alpha', kind: 'HD' }),
      started.http
        .post('/v1/accounts')
        .set(bearer(b))
        .send({ displayName: 'Beta', kind: 'PK', secret: privateKey('2') }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(results.find((result) => result.status === 409)!.body.error.code).toBe(
      'quota_wallets_exceeded',
    );
    const quota = await started.http.get('/v1/quota').set(authHeaders()).expect(200);
    expect(quota.body.wallets).toEqual({ used: 1, limit: 1 });

    const listings = await Promise.all(
      [a, b].map((token) => started.http.get('/v1/accounts').set(bearer(token)).expect(200)),
    );
    expect(
      listings.reduce(
        (sum, result) =>
          sum +
          result.body.accounts.reduce(
            (wallets: number, account: { wallets: number }) => wallets + account.wallets,
            0,
          ),
        0,
      ),
    ).toBe(1);
  });
});

describe('wave-3 cross-workspace derive admission', () => {
  let harness: Harness;

  afterAll(async () => harness?.close());

  it('admits exactly one concurrent derive across workspace mutexes', async () => {
    const started = await listeningHarness(3);
    harness = started.harness;
    await Promise.all([
      createWorkspace(started.http, 'desk-a'),
      createWorkspace(started.http, 'desk-b'),
    ]);
    const [a, b] = await Promise.all([mint(started.http, 'desk-a'), mint(started.http, 'desk-b')]);
    const created = await Promise.all([
      started.http
        .post('/v1/accounts')
        .set(bearer(a))
        .send({ displayName: 'Alpha', kind: 'HD' })
        .expect(201),
      started.http
        .post('/v1/accounts')
        .set(bearer(b))
        .send({ displayName: 'Beta', kind: 'HD' })
        .expect(201),
    ]);

    const results = await Promise.all([
      started.http
        .post(`/v1/accounts/${created[0].body.account.slug as string}/wallets`)
        .set(bearer(a))
        .send({ count: 1 }),
      started.http
        .post(`/v1/accounts/${created[1].body.account.slug as string}/wallets`)
        .set(bearer(b))
        .send({ count: 1 }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(results.find((result) => result.status === 409)!.body.error.code).toBe(
      'quota_wallets_exceeded',
    );
    const quota = await started.http.get('/v1/quota').set(authHeaders()).expect(200);
    expect(quota.body.wallets).toEqual({ used: 3, limit: 3 });
  });
});

describe('wave-3 cross-workspace import admission', () => {
  let harness: Harness;

  afterAll(async () => harness?.close());

  it('rolls back invalid input and admits exactly one concurrent import at the final slot', async () => {
    const started = await listeningHarness(3);
    harness = started.harness;
    await Promise.all([
      createWorkspace(started.http, 'desk-a'),
      createWorkspace(started.http, 'desk-b'),
    ]);
    let [a, b] = await Promise.all([mint(started.http, 'desk-a'), mint(started.http, 'desk-b')]);
    const created = await Promise.all([
      started.http
        .post('/v1/accounts')
        .set(bearer(a))
        .send({ displayName: 'Alpha', kind: 'PK', secret: privateKey('1') })
        .expect(201),
      started.http
        .post('/v1/accounts')
        .set(bearer(b))
        .send({ displayName: 'Beta', kind: 'PK', secret: privateKey('2') })
        .expect(201),
    ]);

    const invalid = await started.http
      .post(`/v1/accounts/${created[0].body.account.slug as string}/wallets/import`)
      .set(bearer(a))
      .send({ privateKey: 'not-a-private-key' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('invalid_private_key');
    // Once core starts, even a validation-coded error is write-order
    // ambiguous. The reservation stays fail-closed until a genuine reopen.
    a = await mint(started.http, 'desk-a');
    let quota = await started.http.get('/v1/quota').set(authHeaders()).expect(200);
    expect(quota.body.wallets).toEqual({ used: 2, limit: 3 });

    const results = await Promise.all([
      started.http
        .post(`/v1/accounts/${created[0].body.account.slug as string}/wallets/import`)
        .set(bearer(a))
        .send({ privateKey: privateKey('3') }),
      started.http
        .post(`/v1/accounts/${created[1].body.account.slug as string}/wallets/import`)
        .set(bearer(b))
        .send({ privateKey: privateKey('4') }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(results.find((result) => result.status === 409)!.body.error.code).toBe(
      'quota_wallets_exceeded',
    );
    quota = await started.http.get('/v1/quota').set(authHeaders()).expect(200);
    expect(quota.body.wallets).toEqual({ used: 3, limit: 3 });

    const walletCounts = await Promise.all(
      [
        { token: a, slug: created[0].body.account.slug as string },
        { token: b, slug: created[1].body.account.slug as string },
      ].map(({ token, slug }) =>
        started.http.get(`/v1/accounts/${slug}/wallets`).set(bearer(token)).expect(200),
      ),
    );
    expect(walletCounts.reduce((sum, result) => sum + result.body.wallets.length, 0)).toBe(3);
  });
});

describe('wave-3 ledger commits per operation', () => {
  it('commits the quota ledger once per account create, derive and import, and not at all for a cold mint', async () => {
    const started = await listeningHarness(10);
    const fs = jest.requireActual<typeof import('node:fs')>('node:fs');
    const rename = jest.spyOn(fs, 'renameSync');
    try {
      const stateFile = `${started.harness.baseDir}/state/state.json`;
      const commits = () => rename.mock.calls.filter(([, to]) => to === stateFile).length;
      await createWorkspace(started.http, 'desk-c');
      const token = await mint(started.http, 'desk-c');

      let before = commits();
      const hd = await started.http.post('/v1/accounts').set(bearer(token))
        .send({ displayName: 'Counted', kind: 'HD' }).expect(201);
      expect(commits() - before).toBe(1);

      before = commits();
      await started.http.post(`/v1/accounts/${hd.body.account.slug as string}/wallets`).set(bearer(token))
        .send({ count: 2 }).expect(201);
      expect(commits() - before).toBe(1);

      const pk = await started.http.post('/v1/accounts').set(bearer(token))
        .send({ displayName: 'Imported', kind: 'PK', secret: privateKey('3') }).expect(201);
      before = commits();
      await started.http.post(`/v1/accounts/${pk.body.account.slug as string}/wallets/import`).set(bearer(token))
        .send({ privateKey: privateKey('4') }).expect(201);
      expect(commits() - before).toBe(1);

      await started.http.delete('/v1/auth/token').set(bearer(token)).expect(204);
      before = commits();
      await mint(started.http, 'desk-c');
      expect(commits() - before).toBe(0);
    } finally {
      rename.mockRestore();
      await started.harness.close();
    }
  });
});

describe('wave-3 memory budget', () => {
  it('refuses a derive past the memory budget with a retry-after, leaving the ledger and signing untouched', async () => {
    const budget = 4 * 1024 * 1024 + 3 * 5 * 1024;
    const harness = await boot({ env: { TEE_HEAP_BUDGET_BYTES: String(budget) } });
    try {
      const http = () => request(harness.app.getHttpServer());
      await createWorkspace(http() as never, 'desk-m');
      const token = (await http().post('/v1/auth/token').set(authHeaders())
        .send({ workspace: 'desk-m', password: PASSWORD }).expect(201)).body.token as string;
      const slug = (await http().post('/v1/accounts').set(bearer(token))
        .send({ displayName: 'Budgeted', kind: 'HD' }).expect(201)).body.account.slug as string;
      await http().post(`/v1/accounts/${slug}/wallets`).set(bearer(token)).send({ count: 2 }).expect(201);

      const refused = await http().post(`/v1/accounts/${slug}/wallets`).set(bearer(token)).send({ count: 1 });
      expect(refused.status).toBe(429);
      expect(refused.body.error).toMatchObject({
        code: 'session_capacity_exceeded',
        details: { scope: 'memory', limit: budget, retryAfterSec: 30 },
      });
      expect(refused.headers['retry-after']).toBe('30');
      expect((await http().get('/v1/quota').set(authHeaders()).expect(200)).body.wallets.used).toBe(3);

      const wallets = await http().get(`/v1/accounts/${slug}/wallets`).set(bearer(token)).expect(200);
      const address = wallets.body.wallets[0].addresses.find((a: { vm: string }) => a.vm === 'evm').publicKey as string;
      await http().post('/v1/sign/message').set(bearer(token)).send({ address, message: 'still signing' }).expect(200);
    } finally {
      await harness.close();
    }
  });
});

describe('wave-3 chunked derivation', () => {
  it('derives in small chunks so other workspaces can run between them', async () => {
    const started = await listeningHarness(100);
    const derive = jest.spyOn(Account.prototype, 'deriveWallets');
    try {
      await createWorkspace(started.http, 'desk-k');
      const token = await mint(started.http, 'desk-k');
      const slug = (await started.http.post('/v1/accounts').set(bearer(token))
        .send({ displayName: 'Chunked', kind: 'HD' }).expect(201)).body.account.slug as string;
      await started.http.post(`/v1/accounts/${slug}/wallets`).set(bearer(token)).send({ count: 25 }).expect(201);
      expect(derive).toHaveBeenCalledWith(25, expect.objectContaining({ chunkSize: 10 }));
      const wallets = await started.http.get(`/v1/accounts/${slug}/wallets`).set(bearer(token)).expect(200);
      expect(wallets.body.wallets).toHaveLength(26);
    } finally {
      derive.mockRestore();
      await started.harness.close();
    }
  });
});
