// Per-handle index from a signer address to its core Address, so a sign finds its wallet without scanning the workspace; every hit is re-verified against live core objects.
import type { Account, Address, Wallet, Workspace } from 'wative-core';

interface Entry {
  readonly address: Address;
  readonly position: number;
}

const AMBIGUOUS = Symbol('ambiguous');
type Slot = Entry | typeof AMBIGUOUS;

const indexes = new WeakMap<Workspace, Map<string, Slot>>();

/** The key core's address filter matches on: surrounding whitespace ignored, EVM hex compared case-insensitively. */
export function signerKey(query: string): string {
  const key = query.trim();
  return key.startsWith('0x') ? key.toLowerCase() : key;
}

/** The live Address for `query`, or null when the caller must fall back to core's full scan (unknown, ambiguous, or stale). */
export function lookupSigner(handle: Workspace, query: string): Address | null {
  const index = indexes.get(handle) ?? build(handle);
  const key = signerKey(query);
  const slot = index.get(key);
  if (slot === undefined || slot === AMBIGUOUS) return null;
  if (verified(handle, key, slot)) return slot.address;
  index.delete(key);
  return null;
}

/** Record a full-scan result; returns true when a built index lacked an address it should have held. */
export function rememberSigner(handle: Workspace, address: Address): boolean {
  const index = indexes.get(handle);
  const wallet = address._wallet as Wallet | undefined;
  const account = wallet?._account as Account | undefined;
  if (!index || !wallet || !account) return false;
  const key = signerKey(String(address.publicKey));
  if (index.has(key)) return false;
  const position = account.wallets.indexOf(wallet);
  if (position < 0) return false;
  index.set(key, { address, position });
  return true;
}

/** Index the wallets an account gained from `fromPosition` on; a no-op until the first sign builds the index. */
export function indexNewWallets(handle: Workspace, account: Account, fromPosition: number): void {
  const index = indexes.get(handle);
  if (index) addWallets(index, account, fromPosition);
}

/** Drop every entry that points into an account that is being removed. */
export function forgetAccount(handle: Workspace, account: Account): void {
  const index = indexes.get(handle);
  if (!index) return;
  for (const [key, slot] of index) {
    if (slot !== AMBIGUOUS && slot.address._wallet?._account === account) index.delete(key);
  }
}

function build(handle: Workspace): Map<string, Slot> {
  const index = new Map<string, Slot>();
  for (const account of handle.accounts) addWallets(index, account, 0);
  indexes.set(handle, index);
  return index;
}

function addWallets(index: Map<string, Slot>, account: Account, fromPosition: number): void {
  const wallets = account.wallets;
  for (let position = fromPosition; position < wallets.length; position += 1) {
    for (const address of wallets[position]!.addresses) {
      const key = signerKey(String(address.publicKey));
      const existing = index.get(key);
      if (existing === undefined) index.set(key, { address, position });
      else if (existing !== AMBIGUOUS && existing.address !== address) index.set(key, AMBIGUOUS);
    }
  }
}

function verified(handle: Workspace, key: string, entry: Entry): boolean {
  const wallet = entry.address._wallet as Wallet | undefined;
  const account = wallet?._account as Account | undefined;
  return (
    account !== undefined
    && handle.accounts.bySlug(account.slug) === account
    && account.wallets[entry.position] === wallet
    && wallet.addresses.includes(entry.address)
    && signerKey(String(entry.address.publicKey)) === key
  );
}
