import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newMnemonic, Workspace, type Account } from 'wative-core';
import {
  forgetAccount,
  indexNewWallets,
  lookupSigner,
  rememberSigner,
} from '../src/session/signer-index';

const PASSWORD = 'Workspace-Passw0rd!x';

/**
 * The signer index, against real core objects. Every hit is re-verified, so a
 * stale entry (a dropped account, a reused slug, a duplicate address) falls back
 * to the full scan instead of signing with the wrong wallet.
 */
describe('signer index', () => {
  let dir: string;
  let handle: Workspace;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'signer-index-'));
    handle = await Workspace.open({ path: join(dir, 'ws'), password: PASSWORD });
  });

  afterEach(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const create = (name: string, mnemonic = newMnemonic(12)): Promise<Account> =>
    handle.accounts.create(name, PASSWORD, mnemonic, undefined, { kind: 'HD', hasOwnPassword: false });
  const firstEvm = (account: Account): string => String(account.wallets[0]!.evm!.publicKey);

  it('resolves every address without a full scan, in the query forms core accepts', async () => {
    const account = await create('Desk');
    await account.deriveWallets(4);
    const filter = jest.spyOn(handle, 'filter');

    for (const wallet of account.wallets) {
      for (const address of wallet.addresses) {
        expect(lookupSigner(handle, String(address.publicKey))).toBe(address);
      }
    }
    const evm = firstEvm(account);
    expect(lookupSigner(handle, evm.toLowerCase())).toBe(account.wallets[0]!.evm);
    expect(lookupSigner(handle, `  ${evm}\n`)).toBe(account.wallets[0]!.evm);
    expect(lookupSigner(handle, `0X${evm.slice(2)}`)).toBeNull();
    expect(filter).not.toHaveBeenCalled();
  });

  it('learns wallets added after the first lookup only through an explicit update', async () => {
    const account = await create('Desk');
    expect(lookupSigner(handle, firstEvm(account))).not.toBeNull();

    const before = account.wallets.length;
    await account.deriveWallets(2);
    const added = String(account.wallets[before]!.evm!.publicKey);
    expect(lookupSigner(handle, added)).toBeNull();

    indexNewWallets(handle, account, before);
    expect(lookupSigner(handle, added)).toBe(account.wallets[before]!.evm);
  });

  it('never returns a dropped account, even before it is forgotten and after its slug is reused', async () => {
    const first = await create('Reuse Me');
    const oldAddress = firstEvm(first);
    expect(lookupSigner(handle, oldAddress)).toBe(first.wallets[0]!.evm);

    await first.drop();
    expect(lookupSigner(handle, oldAddress)).toBeNull();

    const second = await create('Reuse Me');
    expect(String(second.slug)).toBe(String(first.slug));
    indexNewWallets(handle, second, 0);
    forgetAccount(handle, first);
    expect(lookupSigner(handle, oldAddress)).toBeNull();
    expect(lookupSigner(handle, firstEvm(second))).toBe(second.wallets[0]!.evm);
  });

  it('sends an address two accounts share to the full scan', async () => {
    const mnemonic = newMnemonic(12);
    const first = await create('One', mnemonic);
    await create('Two', mnemonic);
    const shared = firstEvm(first);

    expect(lookupSigner(handle, shared)).toBeNull();
    expect(rememberSigner(handle, handle.filter(shared, 'Address')!)).toBe(false);
    expect(lookupSigner(handle, shared)).toBeNull();
  });

  it('reports a full-scan hit the built index lacked, then serves it', async () => {
    const account = await create('Desk');
    expect(lookupSigner(handle, firstEvm(account))).not.toBeNull();
    const before = account.wallets.length;
    await account.deriveWallets(1);
    const missed = account.wallets[before]!.evm!;

    expect(rememberSigner(handle, missed)).toBe(true);
    expect(lookupSigner(handle, String(missed.publicKey))).toBe(missed);
  });

  it('ignores updates until the first lookup builds the index', async () => {
    const account = await create('Desk');
    indexNewWallets(handle, account, 0);
    expect(rememberSigner(handle, account.wallets[0]!.evm!)).toBe(false);
    expect(lookupSigner(handle, firstEvm(account))).toBe(account.wallets[0]!.evm);
  });
});
