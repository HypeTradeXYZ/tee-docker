import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { TeeError } from '../common/tee-error';
import { boundedArray } from '../common/bounded-array';
import { invalidBodyMessage } from '../common/invalid-body';
import { CurrentSession, CurrentTokenTenant, WorkspaceGuard } from '../auth/workspace.guard';
import { RequireScopes, ScopesGuard } from '../auth/scopes.guard';
import {
  AccountScopeGuard,
  AccountTokenTarget,
  WalletScopeGuard,
  WalletTokenTarget,
} from '../auth/scope-binding.guard';
import { SLUG_RE, type Tenant } from '../config/schemas';
import { assertValidAccountSlug } from './account-slug';
import { AccountsService } from './accounts.service';
import { SessionRegistry, type Session } from './session.registry';
import { WalletTagsService } from './wallet-tags.service';
import { WalletBufferService, type SeedAllocatedResult } from './wallet-buffer.service';
import { parseWalletId } from './wallet-id';
import {
  accountView,
  addressView,
  walletView,
  type AccountView,
  type AddressView,
  type WalletView,
} from './views';

const CreateAccount = z.object({
  // Core-compatible normalization/bounds run in AccountsService so direct
  // service callers cannot bypass them and known failures precede quota work.
  displayName: z.string(),
  kind: z.enum(['HD', 'PK']).default('HD'),
  /** Mnemonic for HD (generated when absent), private key for PK. */
  secret: z.string().min(1).optional(),
  // Same grammar as the ?network= selector; it flows straight into core.
  defaultNetwork: z.string().regex(SLUG_RE).optional(),
  /** DESIGN §3's Cold Vault tier: the account locks separately from the session. */
  hasOwnPassword: z.boolean().optional(),
  /** Required when hasOwnPassword is set; otherwise the flag grants nothing. */
  accountPassword: z.string().min(1).max(256).optional(),
  /** BIP-39 length for a server-generated HD mnemonic; only valid when `secret` is absent. */
  wordCount: z.union([
    z.literal(12), z.literal(15), z.literal(18), z.literal(21), z.literal(24),
  ]).optional(),
}).strict();

const DeriveWallets = z.object({ count: z.number().int().positive().max(500) }).strict();
const SeedAllocated = z.object({ count: z.number().int().nonnegative().max(100_000) }).strict();
const ImportKey = z.object({
  privateKey: z.string().min(1),
  vm: z.enum(['evm', 'svm']).optional(),
}).strict();
const SetTags = z.object({ tags: boundedArray(z.string(), 32) }).strict();

@Controller('accounts')
@UseGuards(WorkspaceGuard, ScopesGuard, AccountScopeGuard, WalletScopeGuard)
export class AccountsController {
  constructor(
    private readonly accounts: AccountsService,
    private readonly sessions: SessionRegistry,
    private readonly walletTags: WalletTagsService,
    private readonly buffer: WalletBufferService,
  ) {}

  @Post()
  @HttpCode(201)
  @RequireScopes('write')
  async create(
    @CurrentSession() session: Session,
    @CurrentTokenTenant() tenant: Tenant,
    @Body() body: unknown,
  ): Promise<{ account: AccountView; generatedSecret: boolean }> {
    const parsed = CreateAccount.safeParse(body);
    if (!parsed.success) {
      throw new TeeError(
        'TEE_INVALID_BODY',
        invalidBodyMessage(
          'body must be { displayName, kind?, secret?, defaultNetwork?, hasOwnPassword?, accountPassword?, wordCount? }',
          parsed.error,
          body,
        ),
      );
    }

    const account = await this.accounts.create(session, tenant, parsed.data);
    return {
      account: accountView(account),
      // The mnemonic is NOT returned. A generated secret leaves only through
      // the sealed export path, never in a plain response body.
      generatedSecret: parsed.data.secret === undefined,
    };
  }

  @Delete(':slug')
  @HttpCode(204)
  @RequireScopes('write')
  async drop(@CurrentSession() session: Session, @Param('slug') slug: string): Promise<void> {
    await this.accounts.drop(session, assertValidAccountSlug(slug));
  }

  @Post(':slug/wallets')
  @HttpCode(201)
  @RequireScopes('write')
  async derive(
    @CurrentSession() session: Session,
    @CurrentTokenTenant() tenant: Tenant,
    @Param('slug') slug: string,
    @Body() body: unknown,
  ): Promise<{ before: number; after: number }> {
    const parsed = DeriveWallets.safeParse(body);
    if (!parsed.success) {
      throw new TeeError(
        'TEE_INVALID_BODY',
        invalidBodyMessage('body must be { count }', parsed.error, body),
      );
    }
    return this.accounts.deriveWallets(
      session,
      tenant,
      assertValidAccountSlug(slug),
      parsed.data.count,
    );
  }

  /**
   * Hand this HD account's next wallet to a new user. In buffer mode
   * (BUFFER_SIZE > 0) it returns a pre-derived wallet and refills the buffer
   * asynchronously; otherwise it derives one on demand. One creation request,
   * no key derivation on the critical path.
   */
  @Post(':slug/wallets/allocate')
  @HttpCode(201)
  @RequireScopes('write')
  async allocate(
    @CurrentSession() session: Session,
    @CurrentTokenTenant() tenant: Tenant,
    @Param('slug') slug: string,
  ): Promise<{ wallet: WalletView }> {
    const wallet = await this.buffer.allocate(session, tenant, assertValidAccountSlug(slug));
    return { wallet: walletView(wallet) };
  }

  /**
   * Migration prep for buffer mode: mark the first `count` wallets of this HD
   * account as already allocated, so a pre-existing account whose wallets are
   * bound out of band is not re-issued by the buffer. Idempotent.
   */
  @Post(':slug/wallets/seed-allocated')
  @HttpCode(200)
  @RequireScopes('write')
  async seedAllocated(
    @CurrentSession() session: Session,
    @Param('slug') slug: string,
    @Body() body: unknown,
  ): Promise<SeedAllocatedResult> {
    const parsed = SeedAllocated.safeParse(body);
    if (!parsed.success) {
      throw new TeeError(
        'TEE_INVALID_BODY',
        invalidBodyMessage('body must be { count }', parsed.error, body),
      );
    }
    return this.buffer.seedAllocated(session, assertValidAccountSlug(slug), parsed.data.count);
  }

  @Post(':slug/wallets/import')
  @HttpCode(201)
  @RequireScopes('write')
  async importKey(
    @CurrentSession() session: Session,
    @CurrentTokenTenant() tenant: Tenant,
    @Param('slug') slug: string,
    @Body() body: unknown,
  ): Promise<{ wallet: WalletView }> {
    const parsed = ImportKey.safeParse(body);
    if (!parsed.success) {
      throw new TeeError(
        'TEE_INVALID_BODY',
        invalidBodyMessage('body must be { privateKey, vm? }', parsed.error, body),
      );
    }
    const wallet = await this.accounts.importPrivateKey(
      session,
      tenant,
      assertValidAccountSlug(slug),
      parsed.data.privateKey,
      parsed.data.vm,
    );
    return { wallet: walletView(wallet) };
  }

  @Get(':slug/wallets')
  @RequireScopes('read')
  @AccountTokenTarget('account-slug-param')
  async wallets(
    @CurrentSession() session: Session,
    @Param('slug') slug: string,
    @Query() query: unknown,
  ): Promise<{ wallets: WalletView[]; total?: number; nextAfter?: number | null }> {
    const page = walletPage(query);
    const account = await this.sessions.requireAccount(session, assertValidAccountSlug(slug));
    if (!page) return { wallets: account.wallets.map(walletView) };
    const remaining = account.wallets.filter((wallet) => wallet.id > page.after).sort((a, b) => a.id - b.id);
    const wallets = remaining.slice(0, page.limit);
    return {
      wallets: wallets.map(walletView),
      total: account.wallets.length,
      nextAfter: remaining.length > page.limit ? wallets[wallets.length - 1]!.id : null,
    };
  }

  @Get(':slug/wallets/:id/addresses')
  @RequireScopes('read')
  @AccountTokenTarget('account-slug-param')
  @WalletTokenTarget('slug-id-param')
  async addresses(
    @CurrentSession() session: Session,
    @Param('slug') slug: string,
    @Param('id') id: string,
  ): Promise<{ addresses: AddressView[] }> {
    const walletId = parseWalletId(id);
    const account = await this.sessions.requireAccount(session, assertValidAccountSlug(slug));
    const wallet = account.wallets.byId(walletId);
    if (!wallet) throw new TeeError('TEE_ACCOUNT_NOT_FOUND', `wallet ${id} not found`);
    return { addresses: wallet.addresses.map(addressView) };
  }

  @Put(':slug/wallets/:id/tags')
  @RequireScopes('write')
  async setTags(
    @CurrentSession() session: Session,
    @Param('slug') slug: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<{ wallet: WalletView }> {
    const parsed = SetTags.safeParse(body);
    if (!parsed.success) {
      throw new TeeError(
        'TEE_INVALID_BODY',
        invalidBodyMessage('body must be { tags }', parsed.error, body),
      );
    }
    const walletId = parseWalletId(id);

    const account = await this.sessions.requireAccount(session, assertValidAccountSlug(slug));
    const wallet = account.wallets.byId(walletId);
    if (!wallet) throw new TeeError('TEE_ACCOUNT_NOT_FOUND', `wallet ${id} not found`);

    await this.walletTags.replace(session, wallet, parsed.data.tags);
    return { wallet: walletView(wallet) };
  }
}

const DEFAULT_WALLET_PAGE = 100;
const MAX_WALLET_PAGE = 1000;

/** Opt-in wallet paging read from the caller's own `limit` and `after` keys only; with neither present the full list is returned unchanged. */
function walletPage(query: unknown): { limit: number; after: number } | undefined {
  const source = (typeof query === 'object' && query !== null ? query : {}) as Record<string, unknown>;
  const hasLimit = Object.hasOwn(source, 'limit');
  const hasAfter = Object.hasOwn(source, 'after');
  if (!hasLimit && !hasAfter) return undefined;
  const limit = hasLimit ? pageNumber(source.limit, /^[1-9]\d{0,3}$/) : DEFAULT_WALLET_PAGE;
  const after = hasAfter ? pageNumber(source.after, /^(0|[1-9]\d{0,15})$/) : -1;
  if (limit === undefined || limit > MAX_WALLET_PAGE || after === undefined || !Number.isSafeInteger(after)) {
    throw new TeeError('TEE_INVALID_BODY', 'query must be { limit?, after? } with limit 1-1000 and after a wallet id');
  }
  return { limit, after };
}

/** A single decimal string matching `pattern`; arrays and other shapes are refused. */
function pageNumber(value: unknown, pattern: RegExp): number | undefined {
  return typeof value === 'string' && pattern.test(value) ? Number(value) : undefined;
}
