import request from 'supertest';
import { Logger } from '@nestjs/common';
import { authHeaders, boot, DEFAULT_TENANT, type Harness } from '../harness/boot';

const WS_PASSWORD = 'Workspace-Passw0rd!x';

/**
 * Wave 5B — capacity re-model. Durable pins hold their workspace handle until
 * restart, so the handle cap turns hard. The stay-exposed model resolves that by
 * evicting the least-recently-used durable pin to admit a new one, rather than
 * refusing the new key. Proven here with a tenant handle cap of 2 and three
 * workspaces: bringing the third pin online evicts the oldest-used pin, not the
 * recently-used one, and emits an eviction record.
 */
describe('api-key-capacity-flow', () => {
  let harness: Harness;
  let now = Date.now();
  const custodyClock = (): number => now;
  const http = () => request(harness.app.getHttpServer());
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

  // Provision a workspace + one account, then CLOSE the session so no handle is
  // pinned during setup. Returns the account slug for a later durable mint.
  async function provision(slug: string): Promise<string> {
    await http()
      .post('/v1/workspaces')
      .set(authHeaders())
      .send({ slug, password: WS_PASSWORD })
      .expect(201);
    const wsToken = (
      await http()
        .post('/v1/auth/token')
        .set(authHeaders())
        .send({ workspace: slug, password: WS_PASSWORD })
        .expect(201)
    ).body.token as string;
    const account = (
      await http()
        .post('/v1/accounts')
        .set(bearer(wsToken))
        .send({ displayName: 'Pinned', kind: 'HD' })
        .expect(201)
    ).body.account.slug as string;
    // Drop the workspace token so this workspace holds no handle until it is pinned.
    await http().delete('/v1/auth/token').set(bearer(wsToken)).expect(204);
    return account;
  }

  const mintDurable = (slug: string, account: string) =>
    http()
      .post('/v1/auth/api-key')
      .set(authHeaders())
      .send({ workspace: slug, password: WS_PASSWORD, account })
      .expect(201)
      .then((res) => res.body.token as string);

  const mintWalletKey = (slug: string, account: string, walletId: number) =>
    http()
      .post('/v1/auth/api-key')
      .set(authHeaders())
      .send({ workspace: slug, password: WS_PASSWORD, account, walletId })
      .expect(201)
      .then((res) => res.body.token as string);

  beforeAll(async () => {
    harness = await boot({
      custodyClock,
      env: { TEE_MAX_TOKEN_LEASES_PER_WORKSPACE: '2' },
      tenants: [
        {
          ...DEFAULT_TENANT,
          limits: { maxWorkspaces: 3, maxWallets: 10, maxUnlockedWorkspaces: 2 },
        },
      ],
    });
  });

  afterAll(async () => {
    await harness?.close();
  });

  const whoami = (token: string) => http().get('/v1/auth/whoami').set(bearer(token));
  const evictionCount = (warn: jest.SpyInstance, slug?: string): number =>
    warn.mock.calls
      .map((call) => call[0])
      .filter(
        (record) =>
          typeof record === 'object'
          && record !== null
          && (record as { event?: string }).event === 'durable_key_evicted'
          && (slug === undefined || (record as { workspaceSlug?: string }).workspaceSlug === slug),
      ).length;

  it('evicts the LRU pin by recency (not mint order), and never for a non-durable admission', async () => {
    const acctA = await provision('desk-a');
    const acctB = await provision('desk-b');
    const acctC = await provision('desk-c');

    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    // Pin desk-a first, then desk-b — filling the tenant handle cap of 2.
    const keyA = await mintDurable('desk-a', acctA);
    now += 1000;
    const keyB = await mintDurable('desk-b', acctB);
    now += 1000;

    // Use desk-a AFTER desk-b was minted, so desk-b — not the older-minted
    // desk-a — is the least-recently-used pin. This tells LRU apart from a naive
    // evict-by-creation-order.
    await whoami(keyA).expect(200);
    now += 1000;

    // Admitting desk-c is over the cap: it evicts the LRU pin, desk-b.
    const keyC = await mintDurable('desk-c', acctC);
    await whoami(keyB).expect(401);
    await whoami(keyA).expect(200);
    await whoami(keyC).expect(200);
    expect(evictionCount(warn, 'desk-b')).toBe(1);
    expect(evictionCount(warn, 'desk-a')).toBe(0);

    // desk-a and desk-c now hold the cap. A NON-durable workspace token on desk-b
    // must be refused with a capacity error rather than evicting a durable pin.
    const before = evictionCount(warn);
    const token = await http()
      .post('/v1/auth/token')
      .set(authHeaders())
      .send({ workspace: 'desk-b', password: WS_PASSWORD });
    expect(token.status).toBe(429);
    expect(token.headers['retry-after']).toBeUndefined();
    expect(token.body.error.details).not.toHaveProperty('retryAfterSec');
    await whoami(keyA).expect(200);
    await whoami(keyC).expect(200);
    expect(evictionCount(warn)).toBe(before);

    warn.mockRestore();
  });

  it("budgets durable keys per wallet, evicting that wallet's least-recently-used key, and never takes a workspace token's slot", async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const mintToken = () =>
      http().post('/v1/auth/token').set(authHeaders()).send({ workspace: 'desk-a', password: WS_PASSWORD });
    const token = (await mintToken().expect(201)).body.token as string;
    const account = (
      await http().post('/v1/accounts').set(bearer(token)).send({ displayName: 'Budget', kind: 'HD' }).expect(201)
    ).body.account.slug as string;
    const accountKey = await mintDurable('desk-a', account);
    const keys: string[] = [];
    for (let i = 0; i < 4; i++) {
      keys.push(await mintWalletKey('desk-a', account, 0));
      now += 1000;
    }
    await whoami(keys[0]!).expect(200);
    now += 1000;

    const fifth = await mintWalletKey('desk-a', account, 0);

    await whoami(keys[1]!).expect(401);
    for (const key of [keys[0]!, keys[2]!, keys[3]!, fifth, accountKey]) await whoami(key).expect(200);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'durable_key_evicted', reason: 'binding', workspaceSlug: 'desk-a' }),
    );

    await mintToken().expect(201);
    const third = await mintToken();
    expect(third.status).toBe(429);
    expect(third.body.error.details).toMatchObject({ scope: 'workspace', limit: 2 });
    warn.mockRestore();
  });

  it('evicts no pinned workspace for a durable mint at the cap that gives a wrong password', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const wrong = await http()
      .post('/v1/auth/api-key')
      .set(authHeaders())
      .send({ workspace: 'desk-b', password: 'Wrong-Passw0rd!x', account: 'anything' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('bad_password');
    expect(evictionCount(warn)).toBe(0);
    warn.mockRestore();
  });
});
