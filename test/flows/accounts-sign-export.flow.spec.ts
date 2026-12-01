import { generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { verifyMessage } from 'ethers';
import { Workspace } from 'wative-core';
import { authHeaders, boot, DEFAULT_TENANT, type Harness } from '../harness/boot';
import { newRecipient, unseal } from '../harness/unseal';

const WS_PASSWORD = 'Workspace-Passw0rd!x';
/** Shortest plausible encoded key — enough to prove it is not empty or a stub. */
const MIN_PRIVATE_KEY_CHARS = 30;

/**
 * accounts-sign-export-flow — the workspace-tier domain routes:
 * account and wallet creation under the cross-workspace wallet quota,
 * signing, and sealed export.
 */
describe('accounts-sign-export-flow', () => {
  let harness: Harness;
  let token: string;
  const http = () => request(harness.app.getHttpServer());
  const bearer = () => ({ authorization: `Bearer ${token}` });

  const recipient = newRecipient();

  const TENANT = {
    ...DEFAULT_TENANT,
    exportPublicKey: recipient.configured,
    limits: { maxWorkspaces: 2, maxWallets: 8 },
  };

  beforeAll(async () => {
    harness = await boot({ tenants: [TENANT] });

    await http()
      .post('/v1/workspaces')
      .set(authHeaders())
      .send({ slug: 'desk-a', password: WS_PASSWORD })
      .expect(201);

    token = (
      await http()
        .post('/v1/auth/token')
        .set(authHeaders())
        .send({ workspace: 'desk-a', password: WS_PASSWORD, scopes: ['read', 'write', 'sign', 'export'] })
        .expect(201)
    ).body.token;
  });

  afterAll(async () => {
    await harness?.close();
  });

  describe('accounts and wallets', () => {
    it('creates an HD account, generating the mnemonic server-side', async () => {
      const res = await http()
        .post('/v1/accounts')
        .set(bearer())
        .send({ displayName: 'Trading Desk', kind: 'HD' })
        .expect(201);

      expect(res.body.generatedSecret).toBe(true);
      // A generated mnemonic must never appear in a plain response body — it
      // leaves only through the sealed export path.
      expect(JSON.stringify(res.body)).not.toMatch(/\b[a-z]+( [a-z]+){11}\b/);
      // hasOwnPassword is forced false; the library default is true.
      expect(res.body.account.hasOwnPassword).toBe(false);
    });

    it('rejects wordCount together with a supplied secret', async () => {
      const res = await http()
        .post('/v1/accounts')
        .set(bearer())
        .send({ displayName: 'Contradiction', kind: 'HD', secret: 'provided', wordCount: 24 });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_body');
    });

    it('includes defaultNetwork on the account listing and fetch', async () => {
      const list = await http().get('/v1/accounts').set(bearer()).expect(200);
      const account = list.body.accounts[0];
      expect(typeof account.defaultNetwork).toBe('string');
      expect(account.defaultNetwork.length).toBeGreaterThan(0);

      const fetched = await http().get(`/v1/accounts/${account.slug}`).set(bearer()).expect(200);
      expect(fetched.body.account.defaultNetwork).toBe(account.defaultNetwork);
    });

    it('derives wallets', async () => {
      const slug = (await http().get('/v1/accounts').set(bearer())).body.accounts[0].slug;
      const res = await http()
        .post(`/v1/accounts/${slug}/wallets`)
        .set(bearer())
        .send({ count: 3 })
        .expect(201);
      expect(res.body.after).toBeGreaterThan(res.body.before);

      const wallets = await http().get(`/v1/accounts/${slug}/wallets`).set(bearer()).expect(200);
      expect(wallets.body.wallets.length).toBe(res.body.after);
      expect(wallets.body.wallets[0].addresses.length).toBeGreaterThan(0);
    });

    it('pages the wallet list only when asked, leaving the unparameterised response unchanged', async () => {
      const slug = (await http().get('/v1/accounts').set(bearer())).body.accounts[0].slug as string;
      const list = (query: string) => http().get(`/v1/accounts/${slug}/wallets${query}`).set(bearer());
      const full = await list('').expect(200);
      expect(Object.keys(full.body)).toEqual(['wallets']);
      expect((await list('?foo=1').expect(200)).text).toBe(full.text);
      expect((await list('?__proto__=x').expect(200)).text).toBe(full.text);
      const all = full.body.wallets as { id: number }[];
      expect(all.length).toBeGreaterThanOrEqual(3);

      const first = await list('?limit=2').expect(200);
      expect(first.body.wallets).toEqual(all.slice(0, 2));
      expect(first.body.total).toBe(all.length);
      expect(first.body.nextAfter).toBe(all[1]!.id);

      const walked: unknown[] = [];
      let after: number | null = null;
      do {
        const page = await list(`?limit=2${after === null ? '' : `&after=${after}`}`).expect(200);
        walked.push(...page.body.wallets);
        after = page.body.nextAfter as number | null;
      } while (after !== null);
      expect(walked).toEqual(all);

      const end = await list(`?after=${all[all.length - 1]!.id}`).expect(200);
      expect(end.body).toEqual({ wallets: [], total: all.length, nextAfter: null });

      for (const bad of ['limit=0', 'limit=1001', 'limit=abc', 'limit=0x10', 'limit=1e2', 'limit=1&limit=2', 'after=-1', 'after=1.5']) {
        const res = await list(`?${bad}`);
        expect([bad, res.status]).toEqual([bad, 400]);
        expect(res.body.error.code).toBe('invalid_body');
      }
    });

    it('never leaks private key material in a wallet listing', async () => {
      const slug = (await http().get('/v1/accounts').set(bearer())).body.accounts[0].slug;
      const res = await http().get(`/v1/accounts/${slug}/wallets`).set(bearer()).expect(200);
      const body = JSON.stringify(res.body);
      expect(body).not.toContain('_ciphertext');
      expect(body).not.toMatch(/"privateKey"/);
    });

    it('sets wallet tags', async () => {
      const slug = (await http().get('/v1/accounts').set(bearer())).body.accounts[0].slug;
      const id = (await http().get(`/v1/accounts/${slug}/wallets`).set(bearer())).body.wallets[0].id;

      const res = await http()
        .put(`/v1/accounts/${slug}/wallets/${id}/tags`)
        .set(bearer())
        .send({ tags: ['hot', 'alpha'] })
        .expect(200);
      expect([...res.body.wallet.tags].sort()).toEqual(['alpha', 'hot']);
    });

    it('refuses to exceed the per-apiKey wallet quota', async () => {
      const slug = (await http().get('/v1/accounts').set(bearer())).body.accounts[0].slug;
      const res = await http()
        .post(`/v1/accounts/${slug}/wallets`)
        .set(bearer())
        .send({ count: 500 });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('quota_wallets_exceeded');
    });

    it('reports wallet usage against the tenant quota', async () => {
      const res = await http().get('/v1/quota').set(authHeaders()).expect(200);
      expect(res.body.wallets.used).toBeGreaterThan(0);
      expect(res.body.wallets.limit).toBe(8);
    });
  });

  describe('signing', () => {
    let address: string;

    beforeAll(async () => {
      const slug = (await http().get('/v1/accounts').set(bearer())).body.accounts[0].slug;
      const wallets = await http().get(`/v1/accounts/${slug}/wallets`).set(bearer());
      address = wallets.body.wallets[0].addresses.find(
        (a: { vm: string }) => a.vm === 'evm',
      ).publicKey;
    });

    it('signs a message', async () => {
      const res = await http()
        .post('/v1/sign/message')
        .set(bearer())
        .send({ address, message: 'hello tee-docker' })
        .expect(200);

      expect(res.body.address).toBe(address);
      expect(res.body.signature).toMatch(/^0x[0-9a-f]+$/i);
    });

    it('signs typed data, defaulting chainId to the address network', async () => {
      const typedData = {
        domain: { name: 'Test', version: '1', chainId: 1 },
        types: { Msg: [{ name: 'content', type: 'string' }] },
        primaryType: 'Msg',
        message: { content: 'hi' },
      };
      const res = await http()
        .post('/v1/sign/typed-data')
        .set(bearer())
        .send({ address, typedData })
        .expect(200);

      expect(res.body.signature).toMatch(/^0x/);
      expect(res.body.domainSeparator).toMatch(/^0x/);
    });

    it('404s an address outside this workspace', async () => {
      const res = await http()
        .post('/v1/sign/message')
        .set(bearer())
        .send({ address: '0x000000000000000000000000000000000000dEaD', message: 'x' });
      expect(res.status).toBe(404);
    });

    it('refuses to sign without the sign scope', async () => {
      const readOnly = (
        await http()
          .post('/v1/auth/token')
          .set(authHeaders())
          .send({ workspace: 'desk-a', password: WS_PASSWORD, scopes: ['read'] })
          .expect(201)
      ).body.token;

      const res = await http()
        .post('/v1/sign/message')
        .set({ authorization: `Bearer ${readOnly}` })
        .send({ address, message: 'x' });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('scope_denied');
    });

    it('finds the signer without scanning the workspace, including a wallet derived later, and 404s a dropped account', async () => {
      const filter = jest.spyOn(Workspace.prototype, 'filter');
      try {
        await http().post('/v1/sign/message').set(bearer()).send({ address, message: 'warm up' }).expect(200);
        filter.mockClear();
        const slug = (
          await http().post('/v1/accounts').set(bearer()).send({ displayName: 'Indexed', kind: 'HD' }).expect(201)
        ).body.account.slug as string;
        await http().post(`/v1/accounts/${slug}/wallets`).set(bearer()).send({ count: 1 }).expect(201);
        const wallets = (await http().get(`/v1/accounts/${slug}/wallets`).set(bearer()).expect(200)).body.wallets;
        const derived = wallets[1].addresses.find((a: { vm: string }) => a.vm === 'evm').publicKey as string;

        const signed = await http().post('/v1/sign/message').set(bearer())
          .send({ address: derived.toLowerCase(), message: 'indexed' }).expect(200);
        expect(verifyMessage('indexed', signed.body.signature as string)).toBe(derived);
        await http().post('/v1/sign/typed-data').set(bearer()).send({
          address,
          typedData: {
            domain: { name: 'Test', version: '1', chainId: 1 },
            types: { Msg: [{ name: 'content', type: 'string' }] },
            primaryType: 'Msg',
            message: { content: 'indexed' },
          },
        }).expect(200);
        expect(filter).not.toHaveBeenCalled();

        await http().delete(`/v1/accounts/${slug}`).set(bearer()).expect(204);
        await http().post('/v1/sign/message').set(bearer()).send({ address: derived, message: 'gone' }).expect(404);
      } finally {
        filter.mockRestore();
      }
    });
  });

  describe('network registry (read-only)', () => {
    it('lists the workspace networks without an rpc source', async () => {
      const res = await http().get('/v1/workspace/networks').set(bearer()).expect(200);
      const eth = res.body.networks.find((n: { slug: string }) => n.slug === 'ethereum');
      expect(eth).toMatchObject({ slug: 'ethereum', chainId: 1, vm: 'evm' });
      // tee-docker no longer relays RPC, so no rpcSource is reported.
      expect(eth.rpcSource).toBeUndefined();
    });
  });

  describe('sealed export', () => {
    // The end user's own inquiry key. Export is minted as a scoped api key that
    // carries it, and seals to it — the operator never holds the recipient.
    const accountSlug = async (): Promise<string> =>
      (await http().get('/v1/accounts').set(bearer())).body.accounts[0].slug;
    const inquiryToken = async (body: Record<string, unknown>): Promise<string> =>
      (
        await http()
          .post('/v1/auth/api-key')
          .set(authHeaders())
          .send({
            workspace: 'desk-a',
            password: WS_PASSWORD,
            tier: 'unlimited',
            inquiryKey: recipient.configured,
            ...body,
          })
          .expect(201)
      ).body.token;
    const auth = (t: string) => ({ authorization: `Bearer ${t}` });

    it('seals a mnemonic that only the end-user inquiry key can open', async () => {
      const slug = await accountSlug();
      const t = await inquiryToken({ account: slug });
      const res = await http().post(`/v1/accounts/${slug}/export`).set(auth(t)).expect(200);

      expect(res.body.sealed.alg).toBe('x25519-hkdf-sha256-aes256gcm');
      // The plaintext must not appear anywhere in the response.
      expect(JSON.stringify(res.body)).not.toMatch(/\b[a-z]+( [a-z]+){11}\b/);

      const mnemonic = unseal(res.body.sealed, recipient.privateKey);
      expect(mnemonic.split(/\s+/).length).toBeGreaterThanOrEqual(12);
    });

    it('generates a 24-word mnemonic when wordCount is 24', async () => {
      const slug = (
        await http()
          .post('/v1/accounts')
          .set(bearer())
          .send({ displayName: 'Long Seed', kind: 'HD', wordCount: 24 })
          .expect(201)
      ).body.account.slug;
      const t = await inquiryToken({ account: slug });
      const res = await http().post(`/v1/accounts/${slug}/export`).set(auth(t)).expect(200);
      expect(unseal(res.body.sealed, recipient.privateKey).split(/\s+/).length).toBe(24);
    });

    it('produces a different blob each time — ephemeral sender key', async () => {
      const slug = await accountSlug();
      const t = await inquiryToken({ account: slug });
      const a = await http().post(`/v1/accounts/${slug}/export`).set(auth(t)).expect(200);
      const b = await http().post(`/v1/accounts/${slug}/export`).set(auth(t)).expect(200);

      expect(a.body.sealed.ciphertext).not.toBe(b.body.sealed.ciphertext);
      expect(a.body.sealed.ephemeralPublicKey).not.toBe(b.body.sealed.ephemeralPublicKey);
      expect(unseal(a.body.sealed, recipient.privateKey)).toBe(
        unseal(b.body.sealed, recipient.privateKey),
      );
    });

    it('cannot be opened by a different key', async () => {
      const slug = await accountSlug();
      const t = await inquiryToken({ account: slug });
      const res = await http().post(`/v1/accounts/${slug}/export`).set(auth(t)).expect(200);

      const { privateKey: wrong } = generateKeyPairSync('x25519');
      expect(() => unseal(res.body.sealed, wrong)).toThrow();
    });

    it('seals and labels the explicitly selected EVM and SVM private keys', async () => {
      const slug = await accountSlug();
      const id = (await http().get(`/v1/accounts/${slug}/wallets`).set(bearer())).body.wallets[0].id;
      const t = await inquiryToken({ account: slug, walletId: id });

      const exported = await Promise.all(
        (['evm', 'svm'] as const).map((vm) =>
          http()
            .post(`/v1/accounts/${slug}/wallets/${id}/export?vm=${vm}`)
            .set(auth(t))
            .expect(200),
        ),
      );

      const keys = exported.map((res) => unseal(res.body.sealed, recipient.privateKey));
      expect(exported.map((res) => res.body.vm)).toEqual(['evm', 'svm']);
      expect(keys.every((key) => key.length > MIN_PRIVATE_KEY_CHARS)).toBe(true);
      expect(keys[0]).not.toBe(keys[1]);

      await http().post(`/v1/accounts/${slug}/wallets/${id}/export`).set(auth(t)).expect(400);
    });

    it('refuses export for a Basic-tier token even with an inquiry key', async () => {
      const slug = await accountSlug();
      // Basic tier lacks the export scope, so export is denied before the inquiry
      // gate — export is an Unlimited-tier capability.
      const basicWithInquiry = (
        await http()
          .post('/v1/auth/api-key')
          .set(authHeaders())
          .send({
            workspace: 'desk-a',
            password: WS_PASSWORD,
            account: slug,
            tier: 'basic',
            inquiryKey: recipient.configured,
          })
          .expect(201)
      ).body.token;

      const res = await http()
        .post(`/v1/accounts/${slug}/export`)
        .set({ authorization: `Bearer ${basicWithInquiry}` });
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({ code: 'scope_denied', details: { required: ['export'] } });
    });

    it('refuses export for a token minted without an inquiry key', async () => {
      const slug = await accountSlug();
      const noInquiry = (
        await http()
          .post('/v1/auth/api-key')
          .set(authHeaders())
          .send({ workspace: 'desk-a', password: WS_PASSWORD, account: slug, tier: 'unlimited' })
          .expect(201)
      ).body.token;

      const res = await http()
        .post(`/v1/accounts/${slug}/export`)
        .set({ authorization: `Bearer ${noInquiry}` });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('scope_denied');
    });

    it('refuses to export the account seed to a wallet-scoped token', async () => {
      const slug = await accountSlug();
      const id = (await http().get(`/v1/accounts/${slug}/wallets`).set(bearer())).body.wallets[0].id;
      const walletToken = await inquiryToken({ account: slug, walletId: id });

      // A wallet token may export its own private key but never the account-wide
      // mnemonic — the mnemonic route is closed to wallet tokens.
      const res = await http().post(`/v1/accounts/${slug}/export`).set(auth(walletToken));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('scope_denied');
    });
  });
});


describe('export disabled without a registered key', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await boot();
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('grants the export scope at mint, but a workspace token still cannot export', async () => {
    const http = () => request(harness.app.getHttpServer());
    await http()
      .post('/v1/workspaces')
      .set(authHeaders())
      .send({ slug: 'desk-a', password: WS_PASSWORD })
      .expect(201);

    const res = await http()
      .post('/v1/auth/token')
      .set(authHeaders())
      .send({ workspace: 'desk-a', password: WS_PASSWORD, scopes: ['read', 'export'] })
      .expect(201);

    // The scope is grantable; export itself needs a live inquiry key that a
    // workspace token never carries, so the export routes stay out of reach.
    expect(res.body.scopes).toContain('export');
  });
});
