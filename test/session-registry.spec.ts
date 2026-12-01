import { Logger } from '@nestjs/common';
import { WativeError, Workspace } from 'wative-core';
import type { Paths } from '../src/config/paths';
import type { Tenant } from '../src/config/schemas';
import type { ServiceStateService } from '../src/config/service-state.service';
import { SessionRegistry } from '../src/session/session.registry';
import type { WalletTagsService } from '../src/session/wallet-tags.service';
import { WorkspaceStorageService } from '../src/workspaces/workspace-storage.service';
import { AccountCreationLimiter } from '../src/session/account-creation-limiter';

const testStorage = {
  assertExisting: async () => ({ device: 1, inode: 1, realPath: '/test/workspace' }),
  openExisting: async (
    _tenantId: string,
    slug: string,
    password: string,
    onOpened: (
      handle: Workspace,
      identity: { device: number; inode: number; realPath: string },
    ) => void,
  ) => {
    const handle = await Workspace.open({ path: slug, password });
    onOpened(handle, { device: 1, inode: 1, realPath: '/test/workspace' });
    return handle;
  },
  remove: async () => undefined,
} as unknown as WorkspaceStorageService;

function tenantFixture(maxUnlockedWorkspaces = 2): Tenant {
  return {
    id: 'acme',
    apiKey: 'ak_test_0123456789abcdef',
    secretHash: '0'.repeat(64),
    limits: { maxWorkspaces: 3, maxWallets: 10, maxUnlockedWorkspaces },
    ttl: { workspaceIdleSec: 900, workspaceAbsoluteSec: 3600, accountAbsoluteSec: 300 },
    origins: [],
  };
}

describe('SessionRegistry close failure', () => {
  it('replays pending wallet tags before publishing a cold session', async () => {
    const events: string[] = [];
    const handle = {
      accounts: [],
      lock: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
      close: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
    } as unknown as Workspace;
    const storage = {
      assertExisting: jest.fn(async () => ({ device: 1, inode: 1, realPath: '/test/workspace' })),
      openExisting: jest.fn(async (
        _tenantId: string,
        _slug: string,
        _password: string,
        onOpened: (workspace: Workspace, identity: {
          device: number; inode: number; realPath: string;
        }) => void,
      ) => {
        onOpened(handle, { device: 1, inode: 1, realPath: '/test/workspace' });
        return handle;
      }),
    } as unknown as WorkspaceStorageService;
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: [
            { slug: 'desk-a', createdAt: new Date(0).toISOString(), walletCount: 0 },
          ],
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => {
        events.push('ledger');
        return fn(draft);
      },
    } as unknown as ServiceStateService;
    const walletTags = {
      recoverWorkspace: jest.fn(async () => { events.push('recover'); }),
    } as unknown as WalletTagsService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-tag-recovery-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      storage,
      undefined,
      undefined,
      walletTags,
    );

    await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);
    expect(events).toEqual(['recover', 'ledger']);
    expect(walletTags.recoverWorkspace).toHaveBeenCalledTimes(1);
    await registry.onApplicationShutdown();
  });

  it('retains a failed provisional handle and closes it before a successor provision', async () => {
    const lock = jest.fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error('first provisional lock failed'))
      .mockRejectedValueOnce(new Error('cleanup retry failed'))
      .mockResolvedValue(undefined);
    const handle = { accounts: [], lock, close: lock } as unknown as Workspace;
    const state = {
      close: async () => undefined,
      tenant: () => ({ walletTotal: 0, workspaces: [] }),
    } as unknown as ServiceStateService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-provision-lock-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      testStorage,
    );
    const tenant = tenantFixture();

    await expect(
      registry.provisionWorkspace(tenant, 'desk-a', async (retain) => {
        retain(handle);
        return 'created';
      }),
    ).rejects.toBeInstanceOf(AggregateError);
    expect(registry.workspaceCount).toBe(1);

    await expect(
      registry.provisionWorkspace(tenant, 'desk-a', async () => 'successor'),
    ).resolves.toBe('successor');
    expect(lock).toHaveBeenCalledTimes(3);
    expect(registry.workspaceCount).toBe(0);
    await registry.onApplicationShutdown();
  });

  it('drains a directly in-flight provision before releasing state ownership', async () => {
    let entered!: () => void;
    let release!: () => void;
    const provisionEntered = new Promise<void>((resolve) => { entered = resolve; });
    const provisionBarrier = new Promise<void>((resolve) => { release = resolve; });
    const stateClose = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const state = {
      close: stateClose,
      tenant: () => ({ walletTotal: 0, workspaces: [] }),
      mutate: async <T>(fn: (value: { tenants: Record<string, never> }) => T): Promise<T> =>
        fn({ tenants: {} }),
    } as unknown as ServiceStateService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-provision-shutdown-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      testStorage,
    );

    const provision = registry.provisionWorkspace(tenantFixture(), 'desk-a', async () => {
      entered();
      await provisionBarrier;
      return 'created';
    });
    await provisionEntered;
    const shutdown = registry.onApplicationShutdown();
    await Promise.resolve();
    expect(stateClose).not.toHaveBeenCalled();

    release();
    await expect(provision).resolves.toBe('created');
    await expect(shutdown).resolves.toBeUndefined();
    expect(stateClose).toHaveBeenCalledTimes(1);
  });

  it('keeps a tombstone and retries the old lock before opening a successor', async () => {
    const firstLock = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error('lock probe'))
      .mockResolvedValue(undefined);
    const secondLock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const first = { accounts: [], lock: firstLock, close: firstLock } as unknown as Workspace;
    const second = { accounts: [], lock: secondLock, close: secondLock } as unknown as Workspace;
    const open = jest
      .spyOn(Workspace, 'open')
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);

    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: [
            { slug: 'desk-a', createdAt: new Date(0).toISOString(), walletCount: 0 },
          ],
        },
      },
    };
    const stateClose = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const state = {
      close: stateClose,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const tenant: Tenant = {
      id: 'acme',
      apiKey: 'ak_test_0123456789abcdef',
      secretHash: '0'.repeat(64),
      limits: { maxWorkspaces: 2, maxWallets: 10, maxUnlockedWorkspaces: 2 },
      ttl: { workspaceIdleSec: 900, workspaceAbsoluteSec: 3600, accountAbsoluteSec: 300 },
      origins: [],
    };
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      testStorage,
    );

    const initial = await registry.create(tenant, 'desk-a', 'password', ['read']);
    await expect(registry.release(initial.session.sid, initial.lease.jti)).rejects.toThrow(
      'lock probe',
    );
    expect(registry.size).toBe(0);
    expect(registry.workspaceCount).toBe(1);
    expect(open).toHaveBeenCalledTimes(1);

    const replacement = await registry.create(tenant, 'desk-a', 'password', ['read']);
    expect(replacement.session.sid).not.toBe(initial.session.sid);
    expect(firstLock).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(2);
    expect(registry.workspaceCount).toBe(1);

    await registry.onApplicationShutdown();
    expect(secondLock).toHaveBeenCalledTimes(1);
    expect(stateClose).toHaveBeenCalledTimes(1);
    open.mockRestore();
  });

  it('retains an unpublished handle when reconciliation and cleanup lock both fail', async () => {
    const firstLock = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error('cleanup lock probe'))
      .mockResolvedValue(undefined);
    const secondLock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const first = { accounts: [], lock: firstLock, close: firstLock } as unknown as Workspace;
    const second = { accounts: [], lock: secondLock, close: secondLock } as unknown as Workspace;
    const open = jest
      .spyOn(Workspace, 'open')
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);

    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: [
            { slug: 'desk-a', createdAt: new Date(0).toISOString(), walletCount: 0 },
          ],
        },
      },
    };
    let failReconcile = true;
    const stateClose = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const state = {
      close: stateClose,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => {
        if (failReconcile) {
          failReconcile = false;
          throw new Error('reconcile probe');
        }
        return fn(draft);
      },
    } as unknown as ServiceStateService;
    const tenant: Tenant = {
      id: 'acme',
      apiKey: 'ak_test_0123456789abcdef',
      secretHash: '0'.repeat(64),
      limits: { maxWorkspaces: 2, maxWallets: 10, maxUnlockedWorkspaces: 2 },
      ttl: { workspaceIdleSec: 900, workspaceAbsoluteSec: 3600, accountAbsoluteSec: 300 },
      origins: [],
    };
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-open-failure-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      testStorage,
    );

    await expect(registry.create(tenant, 'desk-a', 'password', ['read'])).rejects.toThrow(
      'failed to initialize and close singleton workspace',
    );
    expect(registry.size).toBe(0);
    expect(registry.workspaceCount).toBe(1);
    expect(open).toHaveBeenCalledTimes(1);

    await registry.create(tenant, 'desk-a', 'password', ['read']);
    expect(firstLock).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(2);
    expect(stateClose).not.toHaveBeenCalled();
    expect(registry.size).toBe(1);
    expect(registry.workspaceCount).toBe(1);

    await registry.onApplicationShutdown();
    expect(secondLock).toHaveBeenCalledTimes(1);
    expect(stateClose).toHaveBeenCalledTimes(1);
    open.mockRestore();
  });

  it('attempts every shutdown lock and reports any workspace that cannot drain', async () => {
    const failedLock = jest.fn<Promise<void>, []>().mockRejectedValue(new Error('drain probe'));
    const successfulLock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const first = { accounts: [], lock: failedLock, close: failedLock } as unknown as Workspace;
    const second = { accounts: [], lock: successfulLock, close: successfulLock } as unknown as Workspace;
    const open = jest
      .spyOn(Workspace, 'open')
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);

    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: ['desk-a', 'desk-b'].map((slug) => ({
            slug,
            createdAt: new Date(0).toISOString(),
            walletCount: 0,
          })),
        },
      },
    };
    const stateClose = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const state = {
      close: stateClose,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const tenant: Tenant = {
      id: 'acme',
      apiKey: 'ak_test_0123456789abcdef',
      secretHash: '0'.repeat(64),
      limits: { maxWorkspaces: 2, maxWallets: 10, maxUnlockedWorkspaces: 2 },
      ttl: { workspaceIdleSec: 900, workspaceAbsoluteSec: 3600, accountAbsoluteSec: 300 },
      origins: [],
    };
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-shutdown-failure-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      testStorage,
    );

    await registry.create(tenant, 'desk-a', 'password', ['read']);
    await registry.create(tenant, 'desk-b', 'password', ['read']);

    await expect(registry.onApplicationShutdown()).rejects.toThrow(
      'failed to lock 1 workspace session(s)',
    );
    expect(failedLock).toHaveBeenCalledTimes(1);
    expect(successfulLock).toHaveBeenCalledTimes(1);
    expect(registry.size).toBe(0);
    expect(registry.workspaceCount).toBe(1);
    expect(stateClose).not.toHaveBeenCalled();
    await expect(registry.create(tenant, 'desk-b', 'password', ['read'])).rejects.toMatchObject({
      code: 'TEE_SESSION_EXPIRED',
    });
    expect(open).toHaveBeenCalledTimes(2);
    open.mockRestore();
  });

  it('continues sweeping independent expired sessions after one lock fails', async () => {
    const failedLock = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error('sweep drain probe'))
      .mockResolvedValue(undefined);
    const successfulLock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const open = jest
      .spyOn(Workspace, 'open')
      .mockResolvedValueOnce({ accounts: [], lock: failedLock, close: failedLock } as unknown as Workspace)
      .mockResolvedValueOnce({ accounts: [], lock: successfulLock, close: successfulLock } as unknown as Workspace);

    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: ['desk-a', 'desk-b'].map((slug) => ({
            slug,
            createdAt: new Date(0).toISOString(),
            walletCount: 0,
          })),
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const tenant: Tenant = {
      id: 'acme',
      apiKey: 'ak_test_0123456789abcdef',
      secretHash: '0'.repeat(64),
      limits: { maxWorkspaces: 2, maxWallets: 10, maxUnlockedWorkspaces: 2 },
      ttl: { workspaceIdleSec: 900, workspaceAbsoluteSec: 3600, accountAbsoluteSec: 300 },
      origins: [],
    };
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-sweep-failure-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      testStorage,
    );
    const first = await registry.create(tenant, 'desk-a', 'password', ['read']);
    const second = await registry.create(tenant, 'desk-b', 'password', ['read']);
    first.session.idleExpiresAt = 0;
    second.session.idleExpiresAt = 0;

    await expect(
      (registry as unknown as { sweep(): Promise<void> }).sweep(),
    ).rejects.toThrow('failed to sweep 1 workspace session(s)');
    expect(failedLock).toHaveBeenCalledTimes(1);
    expect(successfulLock).toHaveBeenCalledTimes(1);
    expect(registry.size).toBe(0);
    expect(registry.workspaceCount).toBe(1);

    await registry.onApplicationShutdown();
    expect(failedLock).toHaveBeenCalledTimes(2);
    expect(registry.workspaceCount).toBe(0);
    open.mockRestore();
  });

  it('waits for an in-flight sweep before locking workspace handles on shutdown', async () => {
    let entered!: () => void;
    let release!: () => void;
    const lockEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const lockBarrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstLock = jest.fn(async () => {
      entered();
      await lockBarrier;
    });
    const secondLock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const accountLock = jest.fn();
    const secondAccounts = Object.assign([], {
      bySlug: () => ({ lock: accountLock }),
    });
    const open = jest
      .spyOn(Workspace, 'open')
      .mockResolvedValueOnce({ accounts: [], lock: firstLock, close: firstLock } as unknown as Workspace)
      .mockResolvedValueOnce({ accounts: secondAccounts, lock: secondLock, close: secondLock } as unknown as Workspace);

    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: ['desk-a', 'desk-b'].map((slug) => ({
            slug,
            createdAt: new Date(0).toISOString(),
            walletCount: 0,
          })),
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const tenant: Tenant = {
      id: 'acme',
      apiKey: 'ak_test_0123456789abcdef',
      secretHash: '0'.repeat(64),
      limits: { maxWorkspaces: 2, maxWallets: 10, maxUnlockedWorkspaces: 2 },
      ttl: { workspaceIdleSec: 900, workspaceAbsoluteSec: 3600, accountAbsoluteSec: 300 },
      origins: [],
    };
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-sweep-shutdown-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      testStorage,
    );
    const first = await registry.create(tenant, 'desk-a', 'password', ['read']);
    const second = await registry.create(tenant, 'desk-b', 'password', ['read']);
    first.session.idleExpiresAt = 0;
    second.session.accounts.set('vault', { state: 'live', expiresAt: 0 });

    const sweeping = (registry as unknown as { runSweep(): Promise<void> }).runSweep();
    await lockEntered;
    let shutdownFinished = false;
    const shutdown = registry.onApplicationShutdown().then(() => {
      shutdownFinished = true;
    });
    await Promise.resolve();
    expect(shutdownFinished).toBe(false);
    expect(secondLock).not.toHaveBeenCalled();
    release();

    await sweeping;
    await shutdown;
    expect(accountLock).toHaveBeenCalledTimes(1);
    expect(secondLock).toHaveBeenCalledTimes(1);
    expect(accountLock.mock.invocationCallOrder[0]).toBeLessThan(
      secondLock.mock.invocationCallOrder[0]!,
    );
    expect(registry.workspaceCount).toBe(0);
    open.mockRestore();
  });

  it('refuses refresh at idle or absolute expiry without extending the lease', async () => {
    const tenant: Tenant = {
      id: 'acme',
      apiKey: 'ak_test_0123456789abcdef',
      secretHash: '0'.repeat(64),
      limits: { maxWorkspaces: 2, maxWallets: 10, maxUnlockedWorkspaces: 2 },
      ttl: { workspaceIdleSec: 900, workspaceAbsoluteSec: 3600, accountAbsoluteSec: 300 },
      origins: [],
    };
    const handle = {
      accounts: [],
      lock: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
      close: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
    } as unknown as Workspace;
    const open = jest.spyOn(Workspace, 'open').mockResolvedValue(handle);
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: [
            { slug: 'desk-a', createdAt: new Date(0).toISOString(), walletCount: 0 },
          ],
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-refresh-expiry-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      testStorage,
    );
    const idle = await registry.create(tenant, 'desk-a', 'password', ['read']);
    const idleLeaseExpiry = idle.lease.expiresAt;
    idle.session.idleExpiresAt = Date.now() - 1;
    await expect(
      registry.refresh(idle.session, idle.lease.jti, tenant.ttl.workspaceIdleSec),
    ).rejects.toMatchObject({ code: 'TEE_SESSION_EXPIRED' });
    expect(idle.lease.expiresAt).toBe(idleLeaseExpiry);
    await registry.destroy(idle.session.sid);

    const absolute = await registry.create(tenant, 'desk-a', 'password', ['read']);
    const absoluteLeaseExpiry = absolute.lease.expiresAt;
    (absolute.session as { absoluteExpiresAt: number }).absoluteExpiresAt = Date.now() - 1;
    await expect(
      registry.refresh(absolute.session, absolute.lease.jti, tenant.ttl.workspaceIdleSec),
    ).rejects.toMatchObject({ code: 'TEE_SESSION_EXPIRED' });
    expect(absolute.lease.expiresAt).toBe(absoluteLeaseExpiry);

    await registry.onApplicationShutdown();
    open.mockRestore();
  });
});

describe('SessionRegistry sweep isolation (H3)', () => {
  const settleWithin = <T>(promise: Promise<T>, ms: number): Promise<'settled' | 'rejected' | 'pending'> =>
    Promise.race([
      promise.then(() => 'settled' as const, () => 'rejected' as const),
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), ms)),
    ]);

  function fakeHandle(close: () => Promise<void>): Workspace {
    return { accounts: Object.assign([], { bySlug: () => undefined }), lock: close, close } as unknown as Workspace;
  }

  function registryFor(handles: Record<string, Workspace>, stateClose = jest.fn(async () => undefined)) {
    const slugs = Object.keys(handles);
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: slugs.map((slug) => ({ slug, createdAt: new Date(0).toISOString(), walletCount: 0 })),
        },
      },
    };
    const state = {
      close: stateClose,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const storage = {
      assertExisting: async () => ({ device: 1, inode: 1, realPath: '/test/workspace' }),
      openExisting: async (
        _tenantId: string,
        slug: string,
        _password: string,
        onOpened: (handle: Workspace, identity: { device: number; inode: number; realPath: string }) => void,
      ) => {
        onOpened(handles[slug]!, { device: 1, inode: 1, realPath: '/test/workspace' });
        return handles[slug]!;
      },
    } as unknown as WorkspaceStorageService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-sweep-isolation-test' } as Paths,
      state,
      { process: slugs.length, leasesPerWorkspace: 2 },
      storage,
    );
    return { registry, stateClose, tenant: tenantFixture(slugs.length) };
  }

  const runSweep = (registry: SessionRegistry): Promise<void> =>
    (registry as unknown as { runSweep(): Promise<void> }).runSweep();

  it('reaps an expired session while another session is busy', async () => {
    let bClosed!: () => void;
    const closedB = new Promise<void>((resolve) => {
      bClosed = resolve;
    });
    const closeA = jest.fn(async () => undefined);
    const { registry, tenant } = registryFor({
      'desk-a': fakeHandle(closeA),
      'desk-b': fakeHandle(async () => bClosed()),
    });
    const a = await registry.create(tenant, 'desk-a', 'password', ['read']);
    const b = await registry.create(tenant, 'desk-b', 'password', ['read']);
    let release!: () => void;
    const busy = registry.withSession(a.session, () => new Promise<void>((resolve) => {
      release = resolve;
    }));
    b.session.idleExpiresAt = 0;

    const round = runSweep(registry);
    expect(await settleWithin(closedB, 1_000)).toBe('settled');
    expect(registry.size).toBe(1);
    expect(closeA).not.toHaveBeenCalled();
    expect(await settleWithin(round, 50)).toBe('pending');

    release();
    await busy;
    await round;
    expect(registry.size).toBe(1);
    await registry.onApplicationShutdown();
  });

  it('skips a session still being swept instead of queueing it again', async () => {
    const { registry, tenant } = registryFor({
      'desk-a': fakeHandle(async () => undefined),
      'desk-b': fakeHandle(async () => undefined),
    });
    const a = await registry.create(tenant, 'desk-a', 'password', ['read']);
    await registry.create(tenant, 'desk-b', 'password', ['read']);
    let release!: () => void;
    const busy = registry.withSession(a.session, () => new Promise<void>((resolve) => {
      release = resolve;
    }));

    const first = runSweep(registry);
    const second = runSweep(registry);
    expect(await settleWithin(second, 1_000)).toBe('settled');
    expect(await settleWithin(first, 50)).toBe('pending');

    release();
    await busy;
    await first;
    await registry.onApplicationShutdown();
  });

  it('releases the state lock when a sweep failure in flight at shutdown is retried successfully', async () => {
    let entered!: () => void;
    const lockEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const failingClose = jest
      .fn<Promise<void>, []>()
      .mockImplementationOnce(async () => {
        entered();
        await barrier;
        throw new Error('sweep lock probe');
      })
      .mockResolvedValue(undefined);
    const { registry, stateClose, tenant } = registryFor({ 'desk-a': fakeHandle(failingClose) });
    const a = await registry.create(tenant, 'desk-a', 'password', ['read']);
    a.session.idleExpiresAt = 0;

    const round = runSweep(registry);
    await lockEntered;
    const shutdown = registry.onApplicationShutdown();
    release();

    await expect(round).rejects.toThrow('failed to sweep 1 workspace session(s)');
    await expect(shutdown).resolves.toBeUndefined();
    expect(failingClose).toHaveBeenCalledTimes(2);
    expect(stateClose).toHaveBeenCalledTimes(1);
    expect(registry.workspaceCount).toBe(0);
  });
});

describe('SessionRegistry workspace deletion lifecycle', () => {
  function fixture(
    handles: Workspace[],
    processCapacity = 2,
  ): {
    registry: SessionRegistry;
    tenant: Tenant;
    open: jest.Mock;
  } {
    const tenant = tenantFixture(processCapacity);
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: ['desk-a', 'desk-b'].map((slug) => ({
            slug,
            createdAt: new Date(0).toISOString(),
            walletCount: 0,
          })),
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const open = jest.fn(async (
      _tenantId: string,
      _slug: string,
      _password: string,
      onOpened: (
        handle: Workspace,
        identity: { device: number; inode: number; realPath: string },
      ) => void,
    ) => {
      const handle = handles.shift();
      if (!handle) throw new Error('unexpected open');
      onOpened(handle, { device: 1, inode: 1, realPath: '/test/workspace' });
      return handle;
    });
    const storage = {
      assertExisting: async () => ({ device: 1, inode: 1, realPath: '/test/workspace' }),
      openExisting: open,
      remove: async () => undefined,
    } as unknown as WorkspaceStorageService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-delete-test' } as Paths,
      state,
      { process: processCapacity, leasesPerWorkspace: 4 },
      storage,
    );
    return { registry, tenant, open };
  }

  afterEach(() => jest.restoreAllMocks());

  it('rejects ordinary deletion of a leased singleton and force revokes every lease', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, tenant } = fixture([{ accounts: [], lock, close: lock } as unknown as Workspace]);
    const first = await registry.create(tenant, 'desk-a', 'password', ['read']);
    const second = await registry.create(tenant, 'desk-a', 'password', ['write']);
    const remove = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);

    await expect(
      registry.deleteWorkspace('acme', 'desk-a', false, () => true, remove),
    ).rejects.toMatchObject({ code: 'TEE_WORKSPACE_IN_USE' });
    expect(remove).not.toHaveBeenCalled();
    expect(registry.get(first.session.sid, first.lease.jti, 'acme', 'desk-a', ['read'], 900)).not.toBeNull();

    await registry.deleteWorkspace('acme', 'desk-a', true, () => true, remove);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(registry.get(first.session.sid, first.lease.jti, 'acme', 'desk-a', ['read'], 900)).toBeNull();
    expect(registry.get(second.session.sid, second.lease.jti, 'acme', 'desk-a', ['write'], 900)).toBeNull();
    expect(registry.workspaceCount).toBe(0);
  });

  it('retains a capacity-charged closing tombstone when lock fails and retries it first', async () => {
    const lock = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error('lock failed'))
      .mockResolvedValue(undefined);
    const { registry, tenant, open } = fixture([
      { accounts: [], lock, close: lock } as unknown as Workspace,
    ]);
    const grant = await registry.create(tenant, 'desk-a', 'password', ['read']);
    const remove = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);

    await expect(
      registry.deleteWorkspace('acme', 'desk-a', true, () => true, remove),
    ).rejects.toThrow('lock failed');
    expect(remove).not.toHaveBeenCalled();
    expect(registry.workspaceCount).toBe(1);
    expect(registry.get(grant.session.sid, grant.lease.jti, 'acme', 'desk-a', ['read'], 900)).toBeNull();

    await registry.deleteWorkspace('acme', 'desk-a', true, () => true, remove);
    expect(lock).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(registry.workspaceCount).toBe(0);
  });

  it('keeps a failed deletion tombstone but does not charge it as an unlocked handle', async () => {
    const firstLock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const secondLock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, tenant } = fixture(
      [
        { accounts: [], lock: firstLock, close: firstLock } as unknown as Workspace,
        { accounts: [], lock: secondLock, close: secondLock } as unknown as Workspace,
      ],
      1,
    );
    await registry.create(tenant, 'desk-a', 'password', ['read']);
    const failedRemove = jest.fn<Promise<void>, []>().mockRejectedValue(new Error('rm failed'));

    await expect(
      registry.deleteWorkspace('acme', 'desk-a', true, () => true, failedRemove),
    ).rejects.toThrow('rm failed');
    expect(registry.workspaceCount).toBe(1);
    await expect(
      registry.provisionWorkspace(tenant, 'desk-a', async () => undefined),
    ).rejects.toMatchObject({ code: 'TEE_WORKSPACE_IN_USE' });

    await registry.create(tenant, 'desk-b', 'password', ['read']);
    await registry.deleteWorkspace('acme', 'desk-a', true, () => true, async () => undefined);
    expect(registry.workspaceCount).toBe(1);
    await registry.onApplicationShutdown();
  });

  it('revokes before draining: active work finishes, later queued work cannot reach core', async () => {
    let releaseActive!: () => void;
    let activeEntered!: () => void;
    const activeBarrier = new Promise<void>((resolve) => {
      releaseActive = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      activeEntered = resolve;
    });
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, tenant } = fixture([{ accounts: [], lock, close: lock } as unknown as Workspace]);
    const grant = await registry.create(tenant, 'desk-a', 'password', ['write']);
    const events: string[] = [];
    const active = registry.withSession(grant.session, async () => {
      events.push('active');
      activeEntered();
      await activeBarrier;
    });
    await entered;

    const deleting = registry.deleteWorkspace(
      'acme',
      'desk-a',
      true,
      () => true,
      async () => {
        events.push('remove');
      },
    );
    await Promise.resolve();
    const queuedCore = jest.fn();
    const queued = registry.withSession(grant.session, queuedCore);
    releaseActive();

    await active;
    await expect(queued).rejects.toMatchObject({ code: 'TEE_SESSION_EXPIRED' });
    await deleting;
    expect(queuedCore).not.toHaveBeenCalled();
    expect(events).toEqual(['active', 'remove']);
    expect(lock).toHaveBeenCalledTimes(1);
  });

  it('does not idle-expire an admitted request, nor kill the shared session, when it queued behind the mutex', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, tenant } = fixture([{ accounts: [], lock, close: lock } as unknown as Workspace]);
    const grant = await registry.create(tenant, 'desk-a', 'password', ['write']);
    // The idle deadline lapsed while the request waited on the mutex; the hard
    // (absolute) deadline is still in the future. The guard already admitted it.
    grant.session.idleExpiresAt = 0;

    const ran = jest.fn();
    await expect(
      registry.withSession(grant.session, async () => { ran(); return 'ok'; }),
    ).resolves.toBe('ok');
    expect(ran).toHaveBeenCalledTimes(1);
    expect(grant.session.unusable).toBe(false);
    // The session was not torn down for everyone: a later operation still runs.
    await expect(registry.withSession(grant.session, async () => 'again')).resolves.toBe('again');
    await registry.onApplicationShutdown();
  });

  it('still refuses an in-flight request once the absolute deadline has passed', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, tenant } = fixture([{ accounts: [], lock, close: lock } as unknown as Workspace]);
    const grant = await registry.create(tenant, 'desk-a', 'password', ['write']);
    (grant.session as { absoluteExpiresAt: number }).absoluteExpiresAt = 0;

    const ran = jest.fn();
    await expect(
      registry.withSession(grant.session, async () => { ran(); return 'nope'; }),
    ).rejects.toMatchObject({ code: 'TEE_SESSION_EXPIRED' });
    expect(ran).not.toHaveBeenCalled();
    expect(grant.session.unusable).toBe(true); // hard-expired sessions are torn down
    await registry.onApplicationShutdown();
  });

  it('serializes provisioning behind the complete delete callback', async () => {
    const { registry, tenant } = fixture([]);
    let releaseDelete!: () => void;
    let deletionEntered!: () => void;
    const deleteBarrier = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      deletionEntered = resolve;
    });
    const events: string[] = [];
    const deleting = registry.deleteWorkspace('acme', 'desk-a', true, () => true, async () => {
      events.push('delete-start');
      deletionEntered();
      await deleteBarrier;
      events.push('delete-end');
    });
    await entered;
    const provisioning = registry.provisionWorkspace(tenant, 'desk-a', async () => {
      events.push('provision');
    });
    await Promise.resolve();
    expect(events).toEqual(['delete-start']);
    releaseDelete();
    await Promise.all([deleting, provisioning]);
    expect(events).toEqual(['delete-start', 'delete-end', 'provision']);
    await registry.onApplicationShutdown();
  });
});

describe('SessionRegistry storage identity and admission ordering', () => {
  afterEach(() => jest.restoreAllMocks());

  it('retires the active singleton instead of leasing after its storage identity changes', async () => {
    const handle = {
      accounts: [],
      lock: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
      close: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
    } as unknown as Workspace;
    // What is on disk now.
    const onDisk = { device: 1, inode: 1, realPath: '/test/workspace' };
    // What the singleton recorded when it opened. The two disagree, which is
    // the whole point: the registry must carry the recorded value back so the
    // storage layer can notice. Driving the rejection off a call counter would
    // pass even if the registry forwarded nothing at all.
    const recorded = { ...onDisk, inode: 2 };
    const storage = {
      assertExisting: jest.fn(
        async (
          _tenantId: string,
          _slug: string,
          expected?: { device: number; inode: number; realPath: string },
        ) => {
          if (expected && expected.inode !== onDisk.inode) {
            throw Object.assign(new Error('storage changed'), { code: 'PROVIDER_IO' });
          }
          return onDisk;
        },
      ),
      openExisting: async (
        _tenantId: string,
        _slug: string,
        _password: string,
        onOpened: (
          workspace: Workspace,
          storageIdentity: { device: number; inode: number; realPath: string },
        ) => void,
      ) => {
        onOpened(handle, recorded);
        return handle;
      },
    } as unknown as WorkspaceStorageService;
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: [
            { slug: 'desk-a', createdAt: new Date(0).toISOString(), walletCount: 0 },
          ],
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-identity-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      storage,
    );

    const initial = await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);
    await expect(
      registry.create(tenantFixture(), 'desk-a', 'password', ['read']),
    ).rejects.toMatchObject({ code: 'PROVIDER_IO' });
    expect(registry.leaseCount).toBe(0);
    expect(registry.size).toBe(0);
    expect(handle.close).toHaveBeenCalledTimes(1);
    // The rejection above is only meaningful if the registry actually handed
    // the recorded identity back. Assert the forwarding directly.
    expect(storage.assertExisting).toHaveBeenCalledWith('acme', 'desk-a', recorded);
    expect(
      registry.get(initial.session.sid, initial.lease.jti, 'acme', 'desk-a', ['read'], 900),
    ).toBeNull();
    await registry.onApplicationShutdown();
  });

  it('returns missing-storage before capacity without opening or reserving a second entry', async () => {
    const first = {
      accounts: [],
      lock: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
      close: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
    } as unknown as Workspace;
    const identity = { device: 1, inode: 1, realPath: '/test/desk-a' };
    const storage = {
      assertExisting: jest.fn(async (_tenantId: string, slug: string) => {
        if (slug === 'desk-b') {
          throw Object.assign(new Error('missing'), { code: 'TEE_WORKSPACE_NOT_FOUND' });
        }
        return identity;
      }),
      openExisting: jest.fn(async (
        _tenantId: string,
        _slug: string,
        _password: string,
        onOpened: (
          workspace: Workspace,
          storageIdentity: { device: number; inode: number; realPath: string },
        ) => void,
      ) => {
        onOpened(first, identity);
        return first;
      }),
    } as unknown as WorkspaceStorageService;
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: ['desk-a', 'desk-b'].map((slug) => ({
            slug,
            createdAt: new Date(0).toISOString(),
            walletCount: 0,
          })),
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-capacity-order-test' } as Paths,
      state,
      { process: 1, leasesPerWorkspace: 2 },
      storage,
    );
    const tenant = tenantFixture(1);
    await registry.create(tenant, 'desk-a', 'password', ['read']);

    await expect(registry.create(tenant, 'desk-b', 'password', ['read'])).rejects.toMatchObject({
      code: 'TEE_WORKSPACE_NOT_FOUND',
    });
    expect(storage.openExisting).toHaveBeenCalledTimes(1);
    expect(registry.workspaceCount).toBe(1);
    expect(registry.size).toBe(1);
    await registry.onApplicationShutdown();
  });
});

describe('wallet reconciliation refuses an undercount (L-13)', () => {
  afterEach(() => jest.restoreAllMocks());

  function build(damaged: string[], walletsPerAccount: number) {
    const draft = {
      tenants: {
        acme: {
          walletTotal: 4,
          workspaces: [{ slug: 'desk-a', createdAt: new Date(0).toISOString(), walletCount: 4 }],
        },
      },
    };
    const mutate = jest.fn(async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft));
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate,
    } as unknown as ServiceStateService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-l13-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      testStorage,
    );
    const session = {
      tenantId: 'acme',
      workspaceSlug: 'desk-a',
      handle: {
        damagedAccountSlugs: damaged,
        accounts: [{ wallets: new Array(walletsPerAccount).fill({}) }],
      },
    } as never;
    return { registry, session, draft, mutate };
  }

  it('leaves the stored count alone when an account record is damaged', async () => {
    // The live collection omits damaged accounts, so writing its count as
    // authoritative permanently lowers the tenant's quota.
    const { registry, session, draft, mutate } = build(['alpha'], 1);
    await registry.syncWalletCount(session);
    expect(mutate).not.toHaveBeenCalled();
    expect(draft.tenants.acme.workspaces[0]!.walletCount).toBe(4);
    expect(draft.tenants.acme.walletTotal).toBe(4);
  });

  it('reconciles normally when nothing is damaged', async () => {
    const { registry, session, draft } = build([], 2);
    await registry.syncWalletCount(session);
    expect(draft.tenants.acme.workspaces[0]!.walletCount).toBe(2);
    expect(draft.tenants.acme.walletTotal).toBe(2);
  });
});

describe('Cold Vault accounts are not exposed by creation (L-07)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('does not record an unlock episode for an own-password account', async () => {
    // requireAccount returns a live-custody account BEFORE it reaches the
    // hasOwnPassword gate, so recording exposure at creation would hand the
    // vault to every lease on the session for the whole account TTL.
    const { AccountsService } = await import('../src/session/accounts.service');
    const recordAccountExposure = jest.fn();
    const lockAccount = jest.fn().mockResolvedValue(undefined);
    const account = { slug: 'vault-a', hasOwnPassword: true, wallets: [], lock: lockAccount };
    const handle = {
      accounts: Object.assign([], { create: jest.fn().mockResolvedValue(account) }),
    };
    const session = { handle, password: 'workspace-password', workspaceSlug: 'desk-a' } as never;
    const tenant = { id: 'acme', limits: { maxWallets: 10 } } as never;
    const state = {
      mutate: async <T>(fn: (d: unknown) => T): Promise<T> =>
        fn({ tenants: { acme: { walletTotal: 0, workspaces: [{ slug: 'desk-a', walletCount: 0 }] } } }),
    };
    const service = new AccountsService(
      {
        acquireCore: async () => () => undefined, assertWalletHeadroom: () => undefined,
        recordAccountExposure,
        requireAccount: jest.fn(),
        syncWalletCount: jest.fn().mockResolvedValue(undefined),
        markUnusable: jest.fn(),
      } as never,
      state as never, new AccountCreationLimiter(10_000, Date.now),
    );

    await service.create(session, tenant, {
      displayName: 'Cold vault account',
      kind: 'HD',
      hasOwnPassword: true,
      accountPassword: 'Vault-Passw0rd!x',
    });
    expect(recordAccountExposure).not.toHaveBeenCalled();
    // Without a custody entry the expiry timer never sees this account, so it
    // must be locked outright or it outlives every other account's TTL.
    expect(lockAccount).toHaveBeenCalledTimes(1);
  });

  it('still records one for an ordinary account', async () => {
    const { AccountsService } = await import('../src/session/accounts.service');
    const recordAccountExposure = jest.fn();
    const account = { slug: 'plain-a', hasOwnPassword: false, wallets: [] };
    const handle = {
      accounts: Object.assign([], { create: jest.fn().mockResolvedValue(account) }),
    };
    const session = { handle, password: 'workspace-password', workspaceSlug: 'desk-a' } as never;
    const tenant = { id: 'acme', limits: { maxWallets: 10 } } as never;
    const state = {
      mutate: async <T>(fn: (d: unknown) => T): Promise<T> =>
        fn({ tenants: { acme: { walletTotal: 0, workspaces: [{ slug: 'desk-a', walletCount: 0 }] } } }),
    };
    const service = new AccountsService(
      {
        acquireCore: async () => () => undefined, assertWalletHeadroom: () => undefined,
        recordAccountExposure,
        requireAccount: jest.fn(),
        syncWalletCount: jest.fn().mockResolvedValue(undefined),
        markUnusable: jest.fn(),
      } as never,
      state as never, new AccountCreationLimiter(10_000, Date.now),
    );

    await service.create(session, tenant, { displayName: 'Plain account', kind: 'HD' });
    expect(recordAccountExposure).toHaveBeenCalledWith(session, 'plain-a');
  });
});

describe('SessionRegistry.lockAllHandlesBestEffort (L-12)', () => {
  afterEach(() => jest.restoreAllMocks());

  function fixture(lock: jest.Mock<Promise<void>, []>) {
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: ['desk-a', 'desk-b'].map((slug) => ({
            slug,
            createdAt: new Date(0).toISOString(),
            walletCount: 0,
          })),
        },
      },
    };
    const stateClose = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const state = {
      close: stateClose,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-l12-test' } as Paths,
      state,
      { process: 4, leasesPerWorkspace: 4 },
      testStorage,
    );
    const handle = { accounts: [], lock, close: lock } as unknown as Workspace;
    jest.spyOn(Workspace, 'open').mockResolvedValue(handle);
    return { registry, stateClose, handle };
  }

  it('locks every handle and reports nothing when all succeed', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry } = fixture(lock);
    await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);
    await registry.create(tenantFixture(), 'desk-b', 'password', ['read']);

    await expect(registry.lockAllHandlesBestEffort()).resolves.toEqual([]);
    expect(lock).toHaveBeenCalledTimes(2);
    expect(registry.workspaceCount).toBe(0);
  });

  it('never throws, and one failure does not stop the others', async () => {
    // A fatal-exit handler cannot let an exception escape, and a wedged
    // workspace must not keep its siblings' keys resident.
    const lock = jest.fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error('core lock failure'))
      .mockResolvedValue(undefined);
    const { registry, stateClose } = fixture(lock);
    await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);
    await registry.create(tenantFixture(), 'desk-b', 'password', ['read']);

    const failures = await registry.lockAllHandlesBestEffort();
    expect(lock).toHaveBeenCalledTimes(2);
    // A handle that would not lock is still held, so the ledger lock is
    // retained rather than inviting a successor onto the same directory.
    expect(failures.map(String).join()).toContain('core lock failure');
    // Released unconditionally: a conditional release made a stranded lock
    // deterministic on a busy service.
    expect(stateClose).toHaveBeenCalledTimes(1);
  });

  it('gives up after the deadline rather than hanging the exit', async () => {
    const lock = jest.fn<Promise<void>, []>().mockImplementation(() => new Promise(() => {}));
    const { registry, stateClose } = fixture(lock);
    await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);

    const failures = await registry.lockAllHandlesBestEffort(25);
    expect(failures.map(String).join()).toContain('timed out');
    // The deadline path releases too: the alternative strands the lock on any
    // fatal error that lands while a request holds the session mutex.
    expect(stateClose).toHaveBeenCalledTimes(1);
  });

  // The shutdown-deadline path: a request still holding the session mutex
  // keeps its handle from closing, but revocation and the ledger release must
  // not wait on it, or a hung request strands the state lock.
  it('revokes and releases the ledger even when a request holds the session mutex', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, stateClose } = fixture(lock);
    const grant = await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);
    void registry.withSession(grant.session, () => new Promise<void>(() => undefined));

    const failures = await registry.lockAllHandlesBestEffort(25);
    expect(failures.map(String).join()).toContain('timed out');
    expect(lock).not.toHaveBeenCalled();
    expect(stateClose).toHaveBeenCalledTimes(1);
    expect(registry.get(grant.session.sid, grant.lease.jti, 'acme', 'desk-a', ['read'], 900)).toBeNull();
  });

  it('locks a workspace whose open is still in flight', async () => {
    // The defect this primitive shipped with: iterating #workspaces alone
    // misses an entry still opening, and reports total success while a fully
    // decrypted handle goes to the grave unlocked.
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, stateClose, handle } = fixture(lock);
    let entered!: () => void;
    let release!: () => void;
    const openEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    jest.spyOn(Workspace, 'open').mockImplementation(async () => {
      entered();
      await gate;
      return handle;
    });

    const creating = registry.create(tenantFixture(), 'desk-a', 'password', ['read']);
    await openEntered;
    const locking = registry.lockAllHandlesBestEffort();
    release();

    await expect(creating).rejects.toMatchObject({ code: 'TEE_SESSION_EXPIRED' });
    await expect(locking).resolves.toEqual([]);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(stateClose).toHaveBeenCalledTimes(1);
  });

  it('releases the ledger process lock so the next boot is not blocked', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, stateClose } = fixture(lock);
    await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);

    await registry.lockAllHandlesBestEffort();
    expect(stateClose).toHaveBeenCalledTimes(1);
  });

  it('records book-keeping failures instead of throwing', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, stateClose } = fixture(lock);
    await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);
    jest
      .spyOn(registry as unknown as { clearAccountTimer: () => void }, 'clearAccountTimer')
      .mockImplementation(() => {
        throw new Error('scheduler exploded');
      });

    // R-14: a throwing book-keeping step must not cost the lock. Before the
    // guards this returned with handle.lock() never called while still
    // releasing the state lock — the inverse of what this primitive promises.
    const failures = await registry.lockAllHandlesBestEffort();
    expect(failures.map(String).join()).toContain('scheduler exploded');
    expect(lock).toHaveBeenCalledTimes(1);
    expect(stateClose).toHaveBeenCalledTimes(1);
  });

  it('still locks the handle when clearAccountTimer throws during close', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, stateClose } = fixture(lock);
    await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);

    jest
      .spyOn(registry as unknown as { clearAccountTimer: () => void }, 'clearAccountTimer')
      .mockImplementation(() => { throw new Error('clearAccountTimer exploded'); });

    await expect(registry.lockAllHandlesBestEffort()).resolves.toBeDefined();
    expect(lock).toHaveBeenCalledTimes(1);
    expect(stateClose).toHaveBeenCalledTimes(1);
  });

  it('still locks the handle when the failure logger itself throws', async () => {
    // The guards' own catch must be total, or the first throwing step aborts
    // the close before handle.lock() — the defect, moved up one frame.
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, stateClose } = fixture(lock);
    await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);
    jest
      .spyOn(registry as unknown as { clearAccountTimer: () => void }, 'clearAccountTimer')
      .mockImplementation(() => { throw new Error('timer clear exploded'); });
    jest
      .spyOn((registry as unknown as { logger: { error: () => void } }).logger, 'error')
      .mockImplementation(() => { throw new Error('logger transport is down'); });

    await expect(registry.lockAllHandlesBestEffort()).resolves.toBeDefined();
    expect(lock).toHaveBeenCalledTimes(1);
    expect(stateClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the revocation fence ahead of the lock', async () => {
    // The anti-reorder pin. Lock-first was disproven: it admits a request
    // against a locked handle, resolves leases, and re-arms an account timer.
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry } = fixture(lock);
    const grant = await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);

    await registry.lockAllHandlesBestEffort();
    expect(
      registry.get(grant.session.sid, grant.lease.jti, 'acme', 'desk-a', ['read'], 900),
    ).toBeNull();
  });

  it('refuses new work once it has run', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry } = fixture(lock);
    await registry.lockAllHandlesBestEffort();
    await expect(
      registry.create(tenantFixture(), 'desk-a', 'password', ['read']),
    ).rejects.toMatchObject({ code: 'TEE_SESSION_EXPIRED' });
  });
});

describe('SessionRegistry.knowsWorkspace (L-10)', () => {
  afterEach(() => jest.restoreAllMocks());

  function build() {
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: [
            { slug: 'desk-a', createdAt: new Date(0).toISOString(), walletCount: 0 },
          ],
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    return new SessionRegistry(
      { dataRoot: '/tmp/session-registry-knows-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      testStorage,
    );
  }

  it('reports ledger rows and unknown slugs without touching core', () => {
    const open = jest.spyOn(Workspace, 'open');
    const registry = build();
    expect(registry.knowsWorkspace('acme', 'desk-a')).toBe(true);
    expect(registry.knowsWorkspace('acme', 'no-such-desk')).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('reports a live entry as known', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    jest.spyOn(Workspace, 'open').mockResolvedValue(
      { accounts: [], lock, close: lock } as unknown as Workspace,
    );
    const registry = build();
    await registry.create(tenantFixture(), 'desk-a', 'password', ['read']);
    expect(registry.knowsWorkspace('acme', 'desk-a')).toBe(true);
    await registry.onApplicationShutdown();
  });
});

describe('SessionRegistry shutdown drain classification (R-02)', () => {
  // Without this, a failing test here leaks its Workspace.open spy and the
  // collateral lands on the C-04 shutdown test under randomized order.
  afterEach(() => jest.restoreAllMocks());

  function fixture(lock: jest.Mock<Promise<void>, []>) {
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: [
            { slug: 'desk-shutdown', createdAt: new Date(0).toISOString(), walletCount: 0 },
          ],
        },
      },
    };
    const stateClose = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const state = {
      close: stateClose,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-r02-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 2 },
      testStorage,
    );
    return { registry, stateClose, handle: { accounts: [], lock, close: lock } as unknown as Workspace };
  }

  /** Park inside Workspace.open so shutdown observes a genuinely in-flight job. */
  function barrier(handle: Workspace) {
    let entered!: () => void;
    let release!: () => void;
    const openEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const open = jest.spyOn(Workspace, 'open').mockImplementation(async () => {
      entered();
      await gate;
      return handle;
    });
    return { openEntered, release, open };
  }

  it('releases the state lock when an in-flight open is correctly rejected at shutdown', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, stateClose, handle } = fixture(lock);
    const { openEntered, release, open } = barrier(handle);

    const creating = registry.create(tenantFixture(), 'desk-shutdown', 'password', ['read']);
    await openEntered;
    const shutdown = registry.onApplicationShutdown();
    release();

    // The registry's own shutdown gate rejects the caller. That is an admission
    // outcome, not a custody failure, so shutdown must still drain cleanly.
    await expect(creating).rejects.toMatchObject({ code: 'TEE_SESSION_EXPIRED' });
    await expect(shutdown).resolves.toBeUndefined();
    expect(lock).toHaveBeenCalledTimes(1);
    expect(stateClose).toHaveBeenCalledTimes(1);
    expect(registry.workspaceCount).toBe(0);
    open.mockRestore();
  });

  it('releases the state lock when an in-flight open fails for a non-shutdown reason', async () => {
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, stateClose } = fixture(lock);
    let entered!: () => void;
    let release!: () => void;
    const openEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const open = jest.spyOn(Workspace, 'open').mockImplementation(async () => {
      entered();
      await gate;
      throw new Error('core refused the open');
    });

    const creating = registry.create(tenantFixture(), 'desk-shutdown', 'password', ['read']);
    await openEntered;
    const shutdown = registry.onApplicationShutdown();
    release();

    // No handle was ever produced, so there is no custody to fail. A generalized
    // fix must cover this, not just the shutdown gate's own error code.
    await expect(creating).rejects.toThrow('core refused the open');
    await expect(shutdown).resolves.toBeUndefined();
    expect(lock).not.toHaveBeenCalled();
    expect(stateClose).toHaveBeenCalledTimes(1);
    expect(registry.workspaceCount).toBe(0);
    open.mockRestore();
  });

  it('releases the state lock when in-flight provisioning is rejected after retaining a handle', async () => {
    // The provisioning path carried the identical defect: a provision that fails
    // after retainHandle used to poison shutdown even though cleanup locked.
    const lock = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
    const { registry, stateClose, handle } = fixture(lock);
    let entered!: () => void;
    let release!: () => void;
    const openEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const provisioning = registry.provisionWorkspace(
      tenantFixture(),
      'desk-provision',
      async (retainHandle) => {
        retainHandle(handle);
        entered();
        await gate;
        throw new Error('seeding failed after the handle was retained');
      },
    );
    await openEntered;
    const shutdown = registry.onApplicationShutdown();
    release();

    await expect(provisioning).rejects.toThrow('seeding failed after the handle was retained');
    await expect(shutdown).resolves.toBeUndefined();
    expect(lock).toHaveBeenCalledTimes(1);
    expect(stateClose).toHaveBeenCalledTimes(1);
    expect(registry.workspaceCount).toBe(0);
  });

  it('retains the entry and the state lock when provisioning cleanup genuinely fails to lock', async () => {
    const lock = jest.fn<Promise<void>, []>().mockRejectedValue(new Error('core lock failure'));
    const { registry, stateClose, handle } = fixture(lock);

    await expect(
      registry.provisionWorkspace(tenantFixture(), 'desk-provision', async (retainHandle) => {
        retainHandle(handle);
        throw new Error('seeding failed');
      }),
    ).rejects.toThrow(/provisioning and core-handle cleanup both failed/);

    await expect(registry.onApplicationShutdown()).rejects.toThrow(
      'failed to lock 1 workspace session(s)',
    );
    expect(registry.workspaceCount).toBe(1);
    expect(stateClose).not.toHaveBeenCalled();
  });

  it('retains the entry and the state lock when an in-flight open genuinely fails to lock', async () => {
    const lock = jest.fn<Promise<void>, []>().mockRejectedValue(new Error('core lock failure'));
    const { registry, stateClose, handle } = fixture(lock);
    const { openEntered, release, open } = barrier(handle);

    const creating = registry.create(tenantFixture(), 'desk-shutdown', 'password', ['read']);
    await openEntered;
    const shutdown = registry.onApplicationShutdown();
    release();

    await expect(creating).rejects.toThrow(/desk-shutdown/);
    // Phase 1 no longer reports it, so the throw-before-delete ordering is the
    // whole safety net: the entry must survive for the phase-2 snapshot.
    // Assert the aggregate carries exactly one error. Matching only the count
    // inside the message would still pass if phase 1 reported it a second time.
    const aggregate = await shutdown.then(
      () => undefined,
      (err: unknown) => err as AggregateError,
    );
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect(aggregate!.errors).toHaveLength(1);
    expect(aggregate!.message).toBe('failed to lock 1 workspace session(s)');
    expect(registry.workspaceCount).toBe(1);
    expect(stateClose).not.toHaveBeenCalled();
    expect(lock.mock.calls.length).toBeGreaterThanOrEqual(2);
    open.mockRestore();
  });
});

describe('SessionRegistry durable-pin lease issuance', () => {
  it('keeps minting on a durable-pinned session after its absolute deadline passes', async () => {
    const handle = {
      accounts: [],
      lock: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
      close: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
    } as unknown as Workspace;
    const open = jest.spyOn(Workspace, 'open').mockResolvedValue(handle);
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: [{ slug: 'desk-a', createdAt: new Date(0).toISOString(), walletCount: 0 }],
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const registry = new SessionRegistry(
      { dataRoot: '/tmp/session-registry-durable-pin-test' } as Paths,
      state,
      { process: 2, leasesPerWorkspace: 4 },
      testStorage,
    );
    const tenant = tenantFixture();

    // A durable ("stay-exposed") lease pins the session resident until restart.
    const durable = await registry.create(tenant, 'desk-a', 'password', ['read'], { durable: true });
    expect(durable.session.leases.size).toBe(1);

    // Drive the pinned session past its original absolute deadline.
    durable.session.absoluteExpiresAt = Date.now() - 1;

    // A wrong password is still rejected, before the window is ever advanced.
    await expect(
      registry.create(tenant, 'desk-a', 'wrong-password', ['read']),
    ).rejects.toMatchObject({ code: 'BAD_PASSWORD' });
    expect(durable.session.absoluteExpiresAt).toBeLessThan(Date.now());

    // The regression: a fresh non-durable mint used to throw TEE_SESSION_EXPIRED
    // "no token lifetime remains". It now succeeds with a live token, and the
    // pinned session's window has moved forward.
    const fresh = await registry.create(tenant, 'desk-a', 'password', ['read']);
    expect(fresh.lease.expiresAt).toBeGreaterThan(Date.now());
    expect(fresh.session.absoluteExpiresAt).toBeGreaterThan(Date.now());

    await registry.onApplicationShutdown();
    open.mockRestore();
  });
});

describe('SessionRegistry durable key budgets', () => {
  let now = 1_000_000;
  const clock = (): number => now;
  let open: jest.SpyInstance;
  let scheduled: number[];

  beforeEach(() => {
    now = 1_000_000;
    scheduled = [];
    const handle = {
      accounts: [],
      lock: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
      close: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
    } as unknown as Workspace;
    open = jest.spyOn(Workspace, 'open').mockResolvedValue(handle);
  });

  afterEach(() => {
    open.mockRestore();
    jest.restoreAllMocks();
  });

  function build(
    capacity: { process: number; leasesPerWorkspace: number; apiKeysPerWallet?: number },
    pressure = { on: false },
  ): SessionRegistry {
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: [{ slug: 'desk-a', createdAt: new Date(0).toISOString(), walletCount: 0 }],
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    const scheduler = {
      set: (_callback: () => void, delayMs: number) => {
        scheduled.push(delayMs);
        return { unref: () => undefined } as unknown as NodeJS.Timeout;
      },
      clear: () => undefined,
    };
    return new SessionRegistry(
      { dataRoot: '/tmp/session-registry-durable-budget-test' } as Paths,
      state,
      capacity,
      testStorage,
      clock,
      scheduler,
      undefined,
      undefined,
      { underPressure: () => pressure.on },
    );
  }

  const tenant = tenantFixture();
  const walletKey = (acct: string, wid: number) => ({ durable: true, account: acct, wallet: { acct, wid } });
  const accountKey = (acct: string) => ({ durable: true, account: acct });

  async function mint(registry: SessionRegistry, binding: Parameters<SessionRegistry['create']>[4]) {
    const grant = await registry.create(tenant, 'desk-a', 'password', ['read'], binding);
    if (binding?.durable) await registry.admitDurable(grant.session, grant.lease.jti);
    now += 10;
    return grant;
  }

  const alive = (registry: SessionRegistry, grant: Awaited<ReturnType<typeof mint>>) =>
    registry.get(
      grant.session.sid,
      grant.lease.jti,
      'acme',
      'desk-a',
      grant.lease.scopes,
      900,
      false,
      {
        ...(grant.lease.account !== undefined ? { account: grant.lease.account } : {}),
        ...(grant.lease.wallet !== undefined ? { wallet: grant.lease.wallet } : {}),
      },
    ) !== null;

  it('counts only workspace tokens against the per-workspace lease cap', async () => {
    const registry = build({ process: 2, leasesPerWorkspace: 2 });
    for (let wid = 0; wid < 3; wid++) await mint(registry, walletKey('app', wid));
    await mint(registry, {});
    await mint(registry, {});
    await expect(mint(registry, {})).rejects.toMatchObject({
      code: 'TEE_SESSION_CAPACITY',
      details: { scope: 'workspace', limit: 2 },
    });
    await registry.onApplicationShutdown();
  });

  it("evicts only the full wallet's least-recently-used key", async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const registry = build({ process: 2, leasesPerWorkspace: 64 });
    const walletA = [];
    for (let i = 0; i < 4; i++) walletA.push(await mint(registry, walletKey('app', 0)));
    const others = [];
    for (let i = 0; i < 4; i++) others.push(await mint(registry, walletKey('app', 1)));
    for (let i = 0; i < 4; i++) others.push(await mint(registry, accountKey('app')));
    others.push(await mint(registry, {}));

    const fifth = await mint(registry, walletKey('app', 0));

    expect(alive(registry, walletA[0]!)).toBe(false);
    for (const grant of [...walletA.slice(1), fifth, ...others]) expect(alive(registry, grant)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'durable_key_evicted', reason: 'binding' }));
    expect(registry.diagnostics()).toMatchObject({ durableKeysPerWalletCap: 4, durableKeysEvicted: 1 });
    await registry.onApplicationShutdown();
  });

  it('picks the victim by last use, not by mint order', async () => {
    const registry = build({ process: 2, leasesPerWorkspace: 64 });
    const keys = [];
    for (let i = 0; i < 4; i++) keys.push(await mint(registry, walletKey('app', 0)));
    expect(alive(registry, keys[0]!)).toBe(true);
    now += 10;

    await mint(registry, walletKey('app', 0));

    expect(alive(registry, keys[0]!)).toBe(true);
    expect(alive(registry, keys[1]!)).toBe(false);
    await registry.onApplicationShutdown();
  });

  it('ends concurrent mints on one wallet with exactly the budget', async () => {
    const registry = build({ process: 2, leasesPerWorkspace: 64 });
    await mint(registry, {});
    const grants = await Promise.all(Array.from({ length: 10 }, () => mint(registry, walletKey('app', 0))));
    const session = grants[0]!.session;
    const onWallet = [...session.leases.values()].filter((lease) => lease.wallet?.wid === 0);
    expect(onWallet).toHaveLength(4);
    expect(onWallet.every((lease) => lease.pending === undefined)).toBe(true);
    await registry.onApplicationShutdown();
  });

  it('never evicts for a key whose mint failed before admission', async () => {
    const registry = build({ process: 2, leasesPerWorkspace: 64 });
    const keys = [];
    for (let i = 0; i < 4; i++) keys.push(await mint(registry, walletKey('app', 0)));
    const failed = await registry.create(tenant, 'desk-a', 'password', ['read'], walletKey('app', 0));
    await registry.release(failed.session.sid, failed.lease.jti);
    for (const grant of keys) expect(alive(registry, grant)).toBe(true);
    await registry.onApplicationShutdown();
  });

  it("evicts the workspace's least-recently-used key under memory pressure and re-arms the unpinned account", async () => {
    const pressure = { on: false };
    const registry = build({ process: 2, leasesPerWorkspace: 64 }, pressure);
    await mint(registry, {});
    const cold = await mint(registry, walletKey('cold', 0));
    registry.recordAccountExposure(cold.session, 'cold', now);
    const warm = await mint(registry, walletKey('warm', 0));

    pressure.on = true;
    await mint(registry, walletKey('warm', 1));

    expect(alive(registry, cold)).toBe(false);
    expect(alive(registry, warm)).toBe(true);
    const custody = cold.session.accounts.get('cold');
    expect(custody).toMatchObject({ state: 'live' });
    expect((custody as { expiresAt: number }).expiresAt).toBeLessThanOrEqual(now + 300_000);
    expect(scheduled.at(-1)).toBeLessThanOrEqual(300_000);
    await registry.onApplicationShutdown();
  });

  it("re-arms an account's custody when a failed mint releases its only durable key", async () => {
    const registry = build({ process: 2, leasesPerWorkspace: 64 });
    await mint(registry, {});
    const failed = await registry.create(tenant, 'desk-a', 'password', ['read'], accountKey('cold'));
    registry.recordAccountExposure(failed.session, 'cold', now);
    expect((failed.session.accounts.get('cold') as { expiresAt: number }).expiresAt).toBeGreaterThan(now + 1e12);

    await registry.release(failed.session.sid, failed.lease.jti);

    expect((failed.session.accounts.get('cold') as { expiresAt: number }).expiresAt).toBeLessThanOrEqual(now + 300_000);
    await registry.onApplicationShutdown();
  });
});

describe('SessionRegistry durable admission over a full cap', () => {
  let now = 5_000_000;
  const closes: string[] = [];
  let opens = 0;
  let open: jest.SpyInstance;

  beforeEach(() => {
    now = 5_000_000;
    closes.length = 0;
    opens = 0;
    open = jest.spyOn(Workspace, 'open').mockImplementation((async (options: { path?: string; password?: string }) => {
      opens += 1;
      if (options.password !== 'password') throw new WativeError('BAD_PASSWORD', 'workspace password is incorrect');
      return {
        accounts: [],
        lock: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(async () => { closes.push(String(options.path)); }),
      } as unknown as Workspace;
    }) as never);
  });

  afterEach(() => open.mockRestore());

  function build(): SessionRegistry {
    const slugs = ['desk-a', 'desk-b', 'desk-c', 'desk-d'];
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: slugs.map((slug) => ({ slug, createdAt: new Date(0).toISOString(), walletCount: 0 })),
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    return new SessionRegistry(
      { dataRoot: '/tmp/session-registry-overcap-test' } as Paths,
      state,
      { process: 8, leasesPerWorkspace: 64 },
      testStorage,
      () => now,
    );
  }

  const tenant = tenantFixture(2);
  const key = (acct: string) => ({ durable: true, account: acct });

  async function mint(registry: SessionRegistry, workspace: string, password = 'password') {
    const grant = await registry.create(tenant, workspace, password, ['read'], key(workspace));
    await registry.admitDurable(grant.session, grant.lease.jti);
    now += 10;
    return grant;
  }

  it('evicts nothing when a durable mint at the cap has the wrong password', async () => {
    const registry = build();
    await mint(registry, 'desk-a');
    await mint(registry, 'desk-b');
    await expect(mint(registry, 'desk-c', 'wrong')).rejects.toMatchObject({ code: 'BAD_PASSWORD' });
    expect(closes).toEqual([]);
    expect(registry.diagnostics().unlockedWorkspaces).toBe(2);
    await registry.onApplicationShutdown();
  });

  it('evicts exactly one pin for concurrent durable mints at the cap, refusing the rest with a short retry', async () => {
    const registry = build();
    await mint(registry, 'desk-a');
    await mint(registry, 'desk-b');
    const results = await Promise.allSettled([mint(registry, 'desk-c'), mint(registry, 'desk-d')]);
    const refused = results.filter((result) => result.status === 'rejected');
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'TEE_SESSION_CAPACITY',
      details: { scope: 'tenant', limit: 2, retryAfterSec: 2 },
    });
    expect(closes).toEqual(['desk-a']);
    expect(registry.diagnostics().unlockedWorkspaces).toBe(2);
    await registry.onApplicationShutdown();
  });

  it('evicts nothing when the over-cap mint fails after opening, before its key is admitted', async () => {
    const registry = build();
    await mint(registry, 'desk-a');
    await mint(registry, 'desk-b');
    const pending = await registry.create(tenant, 'desk-c', 'password', ['read'], key('desk-c'));
    await registry.release(pending.session.sid, pending.lease.jti);
    expect(closes).toEqual(['desk-c']);
    expect(registry.diagnostics().unlockedWorkspaces).toBe(2);
    await registry.onApplicationShutdown();
  });

  it('refuses a durable mint over the cap before opening when the tenant has no pin to evict', async () => {
    const registry = build();
    await registry.create(tenant, 'desk-a', 'password', ['read']);
    await registry.create(tenant, 'desk-b', 'password', ['read']);
    const before = opens;
    await expect(mint(registry, 'desk-c')).rejects.toMatchObject({ code: 'TEE_SESSION_CAPACITY', details: { scope: 'tenant' } });
    expect(opens).toBe(before);
    await registry.onApplicationShutdown();
  });
});

describe('SessionRegistry memory budget', () => {
  const MIB = 1024 * 1024;
  let open: jest.SpyInstance;
  let opens = 0;

  beforeEach(() => {
    opens = 0;
    open = jest.spyOn(Workspace, 'open').mockImplementation((async () => {
      opens += 1;
      return { accounts: [], lock: jest.fn().mockResolvedValue(undefined), close: jest.fn().mockResolvedValue(undefined) } as unknown as Workspace;
    }) as never);
  });

  afterEach(() => open.mockRestore());

  function build(budgetBytes: number, walletCounts: Record<string, number>): SessionRegistry {
    const draft = {
      tenants: {
        acme: {
          walletTotal: 0,
          workspaces: Object.entries(walletCounts).map(([slug, walletCount]) => ({
            slug, createdAt: new Date(0).toISOString(), walletCount,
          })),
        },
      },
    };
    const state = {
      close: async () => undefined,
      tenant: () => draft.tenants.acme,
      mutate: async <T>(fn: (value: typeof draft) => T): Promise<T> => fn(draft),
    } as unknown as ServiceStateService;
    return new SessionRegistry(
      { dataRoot: '/tmp/session-registry-memory-test' } as Paths,
      state,
      { process: 8, leasesPerWorkspace: 64, memory: { budgetBytes, perWorkspaceBytes: 4 * MIB, perWalletBytes: 5 * 1024 } },
      testStorage,
    );
  }

  const tenant = tenantFixture(8);

  it('refuses to open a workspace whose wallets would exceed the budget, before opening it', async () => {
    const registry = build(30 * MIB, { 'desk-a': 1_000, 'desk-b': 5_000 });
    await registry.create(tenant, 'desk-a', 'password', ['read']);
    const before = opens;
    await expect(registry.create(tenant, 'desk-b', 'password', ['read'])).rejects.toMatchObject({
      code: 'TEE_SESSION_CAPACITY',
      details: { scope: 'memory', limit: 30 * MIB, retryAfterSec: 30 },
    });
    expect(opens).toBe(before);
    expect(registry.diagnostics().memory).toMatchObject({ budgetBytes: 30 * MIB, refusals: 1 });
    await registry.onApplicationShutdown();
  });

  it('still admits another token on a workspace that is already open, and frees room when one closes', async () => {
    const registry = build(30 * MIB, { 'desk-a': 1_000, 'desk-b': 5_000 });
    const first = await registry.create(tenant, 'desk-a', 'password', ['read']);
    await expect(registry.create(tenant, 'desk-a', 'password', ['read'])).resolves.toBeDefined();
    await registry.destroy(first.session.sid);
    await expect(registry.create(tenant, 'desk-b', 'password', ['read'])).resolves.toBeDefined();
    await registry.onApplicationShutdown();
  });

  it('reports the wallet headroom left and refuses wallets beyond it', async () => {
    const registry = build(10 * MIB, { 'desk-a': 0 });
    await registry.create(tenant, 'desk-a', 'password', ['read']);
    expect(registry.walletHeadroom()).toBe(Math.floor((6 * MIB) / 5120));
    expect(() => registry.assertWalletHeadroom(registry.walletHeadroom() + 1)).toThrow(
      expect.objectContaining({ code: 'TEE_SESSION_CAPACITY' }),
    );
    expect(() => registry.assertWalletHeadroom(registry.walletHeadroom())).not.toThrow();
    await registry.onApplicationShutdown();
  });
});
