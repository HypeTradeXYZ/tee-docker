import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newMnemonic, Wallet, Workspace } from 'wative-core';
import type { ServiceState } from '../src/config/schemas';
import type { ServiceStateService } from '../src/config/service-state.service';
import type { Session } from '../src/session/session.registry';
import { normalizeWalletTags, planTags, WalletTagsService } from '../src/session/wallet-tags.service';
import { WalletBufferService } from '../src/session/wallet-buffer.service';
import { isReservedTag } from '../src/session/reserved-tags';

/** A wallet that behaves like core's: every tag call that changes something is one full-account write. */
function fixture(initialTags = ['old-a', 'old-b'], workspaceSlug = 'desk-a') {
  const data: ServiceState = {
    tenants: {
      acme: {
        walletTotal: 1,
        workspaces: [{ slug: workspaceSlug, createdAt: new Date(0).toISOString(), walletCount: 1 }],
      },
    },
  };
  const state = {
    tenant: jest.fn((tenantId: string) => data.tenants[tenantId]),
    mutate: jest.fn(async (fn: (draft: ServiceState) => unknown) => fn(data)),
  } as unknown as ServiceStateService;
  let tags = [...initialTags];
  const writes: string[][] = [];
  const write = (): void => {
    writes.push([...tags]);
  };
  const account = {
    slug: 'account-a',
    _persist: jest.fn(async () => write()),
  };
  const wallet = {
    id: 3,
    _account: account,
    get tags() { return [...tags]; },
    clearTags: jest.fn(async () => { if (tags.length > 0) { tags = []; write(); } }),
    addTag: jest.fn(async (tag: string) => { if (!tags.includes(tag)) { tags.push(tag); write(); } }),
    removeTag: jest.fn(async (tag: string) => { if (tags.includes(tag)) { tags = tags.filter((t) => t !== tag); write(); } }),
  } as unknown as Wallet;
  const session = {
    tenantId: 'acme',
    workspaceSlug,
    unusable: false,
    handle: {
      accounts: {
        bySlug: () => ({ wallets: { byId: () => wallet } }),
      },
    },
  } as unknown as Session;
  return {
    data,
    state,
    account,
    wallet,
    session,
    service: new WalletTagsService(state),
    tags: () => tags,
    publicTags: () => tags.filter((tag) => !isReservedTag(tag)),
    writes: () => writes,
    setTags: (next: string[]) => { tags = [...next]; },
  };
}

describe('durable wallet tag replacement', () => {
  it('uses core normalization before journaling and writes only what changes', async () => {
    const f = fixture();
    await f.service.replace(f.session, f.wallet, ['  first  ', 'e\u0301', 'é']);

    expect(f.tags()).toEqual(['first', 'é']);
    expect(f.writes()).toHaveLength(3);
    expect(f.data.tenants.acme.walletTagRecoveries).toBeUndefined();
    expect(f.state.mutate).toHaveBeenCalledTimes(2);
  });

  it('writes once to add one tag to a wallet that already has eight', async () => {
    const existing = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'];
    const f = fixture(existing);
    await f.service.replace(f.session, f.wallet, [...existing, 't9']);
    expect(f.tags()).toEqual([...existing, 't9']);
    expect(f.writes()).toHaveLength(1);
  });

  it('keeps an allocated wallet marked on disk at every step of a replace', async () => {
    const f = fixture(['sys:allocated', 'old-a', 'old-b']);
    await f.service.replace(f.session, f.wallet, ['new-a', 'new-b']);
    expect(f.publicTags()).toEqual(['new-a', 'new-b']);
    expect(f.writes().length).toBeGreaterThan(0);
    expect(f.writes().every((written) => written.includes('sys:allocated'))).toBe(true);
  });

  it('keeps the requested order when a request reorders existing tags', async () => {
    const f = fixture(['a', 'b', 'c']);
    await f.service.replace(f.session, f.wallet, ['c', 'b', 'a']);
    expect(f.tags()).toEqual(['c', 'b', 'a']);
  });

  it('does no durable work when the normalized target is unchanged', async () => {
    const f = fixture(['first', 'é']);
    await f.service.replace(f.session, f.wallet, [' first ', 'e\u0301']);
    expect(f.state.mutate).not.toHaveBeenCalled();
    expect(f.writes()).toHaveLength(0);
  });

  it('does no durable work when only the position of a reserved tag differs', async () => {
    const f = fixture(['sys:allocated', 'vip']);
    await f.service.replace(f.session, f.wallet, ['vip']);
    expect(f.state.mutate).not.toHaveBeenCalled();
    expect(f.writes()).toHaveLength(0);
  });

  it('treats constructor as an own workspace-recovery key', async () => {
    const f = fixture(['old'], 'constructor');
    f.data.tenants.acme.walletTagRecoveries = {};

    await expect(f.service.recoverWorkspace(f.session)).resolves.toBeUndefined();
    expect(f.writes()).toHaveLength(0);

    await f.service.replace(f.session, f.wallet, ['new']);
    expect(f.tags()).toEqual(['new']);
    expect(f.data.tenants.acme.walletTagRecoveries).toBeUndefined();
    expect(f.state.mutate).toHaveBeenCalledTimes(2);
  });

  it('restores the exact old set and preserves the forward error after a middle write fails', async () => {
    const f = fixture();
    const forward = new Error('forward add failed');
    const add = jest.mocked(f.wallet.addTag).getMockImplementation()!;
    jest.mocked(f.wallet.addTag)
      .mockImplementationOnce(add)
      .mockRejectedValueOnce(forward);

    await expect(f.service.replace(f.session, f.wallet, ['new-a', 'new-b', 'new-c']))
      .rejects.toBe(forward);
    expect(f.tags()).toEqual(['old-a', 'old-b']);
    expect(f.data.tenants.acme.walletTagRecoveries).toBeUndefined();
    expect(f.session.unusable).toBe(false);
  });

  it('retires the session and retains recovery when rollback cannot complete', async () => {
    const f = fixture();
    const forward = new Error('forward add failed');
    const rollback = new Error('rollback add failed');
    jest.mocked(f.wallet.addTag).mockRejectedValueOnce(forward).mockRejectedValueOnce(rollback);

    const result = f.service.replace(f.session, f.wallet, ['new-a']);
    await expect(result).rejects.toBeInstanceOf(AggregateError);
    await expect(result).rejects.toMatchObject({ errors: [forward, rollback] });
    expect(f.session.unusable).toBe(true);
    expect(f.data.tenants.acme.walletTagRecoveries?.['desk-a']?.oldTags).toEqual(['old-a', 'old-b']);
  });

  it('rewrites the unchanged old set when the failed write left memory untouched, and retires the session if that fails', async () => {
    const f = fixture();
    const forward = new Error('forward clear failed');
    const rollback = new Error('rollback confirmation failed');
    jest.mocked(f.wallet.clearTags).mockRejectedValueOnce(forward);
    f.account._persist.mockRejectedValueOnce(rollback);

    await expect(f.service.replace(f.session, f.wallet, ['new-a']))
      .rejects.toMatchObject({ errors: [forward, rollback] });
    expect(f.account._persist).toHaveBeenCalledTimes(1);
    expect(f.session.unusable).toBe(true);
    expect(f.data.tenants.acme.walletTagRecoveries?.['desk-a']).toBeDefined();
  });

  it('does not roll back a confirmed target when journal deletion is indeterminate', async () => {
    const f = fixture();
    const finalization = new Error('journal delete committed then threw');
    jest.mocked(f.state.mutate)
      .mockImplementationOnce(async (fn: (draft: ServiceState) => unknown) => fn(f.data))
      .mockImplementationOnce(async (fn: (draft: ServiceState) => unknown) => {
        fn(f.data);
        throw finalization;
      });

    await expect(f.service.replace(f.session, f.wallet, ['new-a', 'new-b']))
      .rejects.toBe(finalization);
    expect(f.tags()).toEqual(['new-a', 'new-b']);
    expect(f.account._persist).not.toHaveBeenCalled();
    expect(f.session.unusable).toBe(true);
  });

  it('does not repeat a confirmed rollback when journal deletion is indeterminate', async () => {
    const f = fixture();
    const forward = new Error('forward add failed');
    const finalization = new Error('journal delete ambiguous');
    jest.mocked(f.wallet.addTag).mockRejectedValueOnce(forward);
    jest.mocked(f.state.mutate)
      .mockImplementationOnce(async (fn: (draft: ServiceState) => unknown) => fn(f.data))
      .mockImplementationOnce(async (fn: (draft: ServiceState) => unknown) => {
        fn(f.data);
        throw finalization;
      });

    await expect(f.service.replace(f.session, f.wallet, ['new-a']))
      .rejects.toMatchObject({ errors: [forward, finalization] });
    expect(f.tags()).toEqual(['old-a', 'old-b']);
    expect(f.wallet.clearTags).toHaveBeenCalledTimes(1);
    expect(f.session.unusable).toBe(true);
  });

  it('replays an interrupted old-value snapshot with only the writes it needs', async () => {
    const f = fixture(['old-a', 'partial']);
    f.data.tenants.acme.walletTagRecoveries = {
      'desk-a': { accountSlug: 'account-a', walletId: 3, oldTags: ['old-a', 'old-b'] },
    };

    await f.service.recoverWorkspace(f.session);
    expect(f.tags()).toEqual(['old-a', 'old-b']);
    expect(f.writes()).toHaveLength(2);
    expect(f.data.tenants.acme.walletTagRecoveries).toBeUndefined();
  });

  it('keeps recovery durable when replay fails', async () => {
    const f = fixture(['partial-new']);
    f.data.tenants.acme.walletTagRecoveries = {
      'desk-a': { accountSlug: 'account-a', walletId: 3, oldTags: ['old-a'] },
    };
    jest.mocked(f.wallet.removeTag).mockRejectedValueOnce(new Error('replay failed'));

    await expect(f.service.recoverWorkspace(f.session)).rejects.toThrow('replay failed');
    expect(f.data.tenants.acme.walletTagRecoveries?.['desk-a']).toBeDefined();
  });

  it('quarantines an unrecoverable journal so the workspace stays openable', async () => {
    const f = fixture(['x']);
    f.data.tenants.acme.walletTagRecoveries = {
      'desk-a': { accountSlug: 'gone', walletId: 3, oldTags: ['old-a', 'old-b'] },
    };
    (f.session.handle.accounts as unknown as { bySlug: () => undefined }).bySlug = () => undefined;

    await expect(f.service.recoverWorkspace(f.session)).resolves.toBeUndefined();
    expect(f.data.tenants.acme.walletTagRecoveries).toBeUndefined();
    expect(f.writes()).toHaveLength(0);
  });

  it('restores an interrupted real 2.4.4 account before a reopened handle is usable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wallet-tag-recovery-'));
    const password = 'Workspace-Passw0rd!x';
    try {
      let workspace = await Workspace.open({ path: root, password });
      const account = await workspace.accounts.create(
        'tag recovery',
        password,
        newMnemonic(),
        undefined,
        { kind: 'HD', hasOwnPassword: false },
      );
      const wallet = account.wallets[0];
      await wallet.addTag('old-a');
      await wallet.addTag('old-b');
      const accountSlug = String(account.slug);
      await wallet.clearTags();
      await wallet.addTag('partial-new');
      await workspace.lock();

      const data: ServiceState = {
        tenants: {
          acme: {
            walletTotal: 1,
            workspaces: [
              { slug: 'desk-a', createdAt: new Date(0).toISOString(), walletCount: 1 },
            ],
            walletTagRecoveries: {
              'desk-a': { accountSlug, walletId: 0, oldTags: ['old-a', 'old-b'] },
            },
          },
        },
      };
      const state = {
        tenant: () => data.tenants.acme,
        mutate: async (fn: (draft: ServiceState) => unknown) => fn(data),
      } as unknown as ServiceStateService;
      workspace = await Workspace.open({ path: root, password });
      const session = {
        tenantId: 'acme', workspaceSlug: 'desk-a', handle: workspace, unusable: false,
      } as unknown as Session;

      await new WalletTagsService(state).recoverWorkspace(session);
      expect(workspace.accounts.bySlug(accountSlug as never)?.wallets[0].tags)
        .toEqual(['old-a', 'old-b']);
      await workspace.lock();

      workspace = await Workspace.open({ path: root, password });
      expect(workspace.accounts.bySlug(accountSlug as never)?.wallets[0].tags)
        .toEqual(['old-a', 'old-b']);
      expect(data.tenants.acme.walletTagRecoveries).toBeUndefined();
      await workspace.lock();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('tag plans', () => {
  it('always ends at the requested tags without ever dropping a kept reserved tag, in random cases', () => {
    const pool = ['a', 'b', 'c', 'd', 'e', 'sys:allocated', 'sys:other'];
    let seed = 7;
    const random = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const pick = (): string[] => pool.filter(() => random(2) === 0).sort(() => random(3) - 1);
    for (let i = 0; i < 2_000; i += 1) {
      const current = pick();
      const desired = pick();
      const plan = planTags(current, desired);
      let tags = [...current];
      const states: string[][] = [];
      if (plan.clear) { tags = []; states.push([...tags]); }
      for (const tag of plan.remove) { tags = tags.filter((t) => t !== tag); states.push([...tags]); }
      for (const tag of plan.add) { if (!tags.includes(tag)) tags.push(tag); states.push([...tags]); }
      expect(new Set(tags)).toEqual(new Set(desired));
      expect(tags.filter((t) => !isReservedTag(t))).toEqual(desired.filter((t) => !isReservedTag(t)));
      for (const kept of current.filter((t) => isReservedTag(t) && desired.includes(t))) {
        expect(states.every((state) => state.includes(kept))).toBe(true);
      }
    }
  });
});

describe('wallet tag validation compatibility', () => {
  it('uses the pinned core rules without touching a real account', async () => {
    await expect(normalizeWalletTags(['  alpha  ', 'e\u0301', 'é']))
      .resolves.toEqual(['alpha', 'é']);
    await expect(normalizeWalletTags(['java\u200bscript:alert']))
      .rejects.toMatchObject({ code: 'PARAMETER_ERROR' });
    await expect(normalizeWalletTags(['a'.repeat(65)]))
      .rejects.toMatchObject({ code: 'PARAMETER_ERROR' });
  });
});

describe('reserved tag protection', () => {
  it('strips reserved tags from a caller replace', async () => {
    const f = fixture(['old-a']);
    await f.service.replace(f.session, f.wallet, ['vip', 'sys:allocated', 'sys:anything']);
    expect(f.tags()).toEqual(['vip']);
  });

  it('strips a reserved tag smuggled past the filter with surrounding whitespace', async () => {
    const f = fixture(['old-a']);
    await f.service.replace(f.session, f.wallet, [
      'vip',
      ' sys:allocated',
      '  sys:allocated  ',
      ' sys:allocated',
    ]);
    expect(f.tags()).toEqual(['vip']);
    expect(f.tags().some((tag) => tag.startsWith('sys:'))).toBe(false);
  });

  it('preserves an existing reserved tag across a caller replace', async () => {
    const f = fixture(['sys:allocated', 'old-a']);
    await f.service.replace(f.session, f.wallet, ['vip']);
    expect(f.publicTags()).toEqual(['vip']);
    expect(f.tags()).toContain('sys:allocated');
  });

  it('sets a reserved tag idempotently via the service-only path, in one write', async () => {
    const f = fixture(['vip']);
    await f.service.setReservedTag(f.session, f.wallet, 'sys:allocated');
    expect(f.tags()).toEqual(['vip', 'sys:allocated']);
    expect(f.writes()).toHaveLength(1);
    await f.service.setReservedTag(f.session, f.wallet, 'sys:allocated');
    expect(f.writes()).toHaveLength(1);
  });

  it('marks a wallet reserved in one write with no journal', async () => {
    const f = fixture(['vip']);
    await f.service.markReserved(f.wallet, 'sys:allocated');
    await f.service.markReserved(f.wallet, 'sys:allocated');
    expect(f.tags()).toEqual(['vip', 'sys:allocated']);
    expect(f.writes()).toHaveLength(1);
    expect(f.state.mutate).not.toHaveBeenCalled();
  });
});

describe('seed-allocated', () => {
  it('marks wallets with one write each and no ledger commits, leaving earlier marks and other tags', async () => {
    const f = fixture();
    const wallets = Array.from({ length: 6 }, (_, id) => {
      const w = fixture(id === 2 ? ['vip'] : id === 4 ? ['sys:allocated'] : []);
      Object.assign(w.wallet, { id });
      return w;
    });
    const account = {
      organizationType: 'HD',
      wallets: Object.assign(wallets.map((w) => w.wallet), { map: Array.prototype.map }),
    };
    const sessions = { requireAccount: jest.fn(async () => account) };
    const buffer = new WalletBufferService(
      { enabled: true, batchSize: 10, lowWatermark: 2, seedBudgetMs: 5_000 },
      sessions as never,
      {} as never,
      f.service,
      f.state,
    );

    await expect(buffer.seedAllocated(f.session, 'account-a', 4))
      .resolves.toEqual({ allocated: 5, total: 6, complete: true });
    expect(wallets.slice(0, 4).map((w) => w.tags())).toEqual([
      ['sys:allocated'], ['sys:allocated'], ['vip', 'sys:allocated'], ['sys:allocated'],
    ]);
    expect(wallets.reduce((sum, w) => sum + w.writes().length, 0)).toBe(4);
    expect(f.state.mutate).not.toHaveBeenCalled();
  });

  /** An account whose wallets cost `markMs` of a fake clock per mark and whose lookup costs `lookupMs`, listed out of id order. */
  function timedSeed(size: number, budgetMs: number, markMs: number, lookupMs = 0) {
    const f = fixture();
    let now = 0;
    const marked: number[] = [];
    const wallets = Array.from({ length: size }, (_, id) => {
      const w = fixture([]);
      const addTag = w.wallet.addTag.bind(w.wallet);
      Object.assign(w.wallet, {
        id,
        addTag: async (tag: string) => {
          now += markMs;
          await addTag(tag);
          marked.push(id);
        },
      });
      return w;
    });
    const account = {
      organizationType: 'HD',
      wallets: Object.assign([...wallets].reverse().map((w) => w.wallet), { map: Array.prototype.map }),
    };
    const sessions = {
      requireAccount: jest.fn(async () => {
        now += lookupMs;
        return account;
      }),
    };
    const buffer = new WalletBufferService(
      { enabled: true, batchSize: 10, lowWatermark: 2, seedBudgetMs: budgetMs },
      sessions as never,
      {} as never,
      f.service,
      f.state,
      () => now,
    );
    return {
      wallets,
      marked,
      seed: async (count: number) => {
        const start = now;
        const result = await buffer.seedAllocated(f.session, 'account-a', count);
        return { result, heldMs: now - start };
      },
    };
  }

  it('stops before a mark that would overrun its budget, and the same call again continues in id order', async () => {
    const t = timedSeed(8, 100, 30);

    const first = await t.seed(7);
    expect(first.result).toEqual({ allocated: 3, total: 8, complete: false });
    expect(first.heldMs).toBeLessThanOrEqual(100);
    const second = await t.seed(7);
    expect(second.result).toEqual({ allocated: 6, total: 8, complete: false });
    expect(second.heldMs).toBeLessThanOrEqual(100);
    await expect(t.seed(7)).resolves.toEqual({ result: { allocated: 7, total: 8, complete: true }, heldMs: 30 });
    await expect(t.seed(7)).resolves.toEqual({ result: { allocated: 7, total: 8, complete: true }, heldMs: 0 });

    expect(t.marked).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(t.wallets[7]!.tags()).toEqual([]);
    expect(t.wallets.reduce((sum, w) => sum + w.writes().length, 0)).toBe(7);
  });

  it.each([
    ['the account lookup alone used up the budget', 30, 150],
    ['a single mark takes longer than the budget', 250, 0],
  ])('still marks one wallet per call when %s, so re-calling always finishes', async (_case, markMs, lookupMs) => {
    const t = timedSeed(4, 100, markMs, lookupMs);

    await expect(t.seed(3)).resolves.toMatchObject({ result: { allocated: 1, total: 4, complete: false } });
    await expect(t.seed(3)).resolves.toMatchObject({ result: { allocated: 2, total: 4, complete: false } });
    await expect(t.seed(3)).resolves.toMatchObject({ result: { allocated: 3, total: 4, complete: true } });
    expect(t.marked).toEqual([0, 1, 2]);
  });

  it('reports a zero count as complete without writing', async () => {
    const t = timedSeed(2, 100, 30);
    await expect(t.seed(0)).resolves.toEqual({ result: { allocated: 0, total: 2, complete: true }, heldMs: 0 });
    expect(t.marked).toEqual([]);
  });
});
