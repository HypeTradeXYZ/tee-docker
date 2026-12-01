import { Body, Controller, HttpCode, Logger, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import type { Address } from 'wative-core';
import { TeeError } from '../common/tee-error';
import { invalidBodyMessage } from '../common/invalid-body';
import { CurrentSession, WorkspaceGuard } from '../auth/workspace.guard';
import { RequireScopes, ScopesGuard } from '../auth/scopes.guard';
import { AccountScopeGuard, WalletScopeGuard } from '../auth/scope-binding.guard';
import { SessionRegistry, type Session } from './session.registry';
import { assertTypedDataBounds, type TypedDataInput } from './typed-data-bounds';
import { lookupSigner, rememberSigner } from './signer-index';

const SignMessage = z.object({
  address: z.string().min(1).max(128),
  message: z.string(),
  encoding: z.enum(['personal_sign', 'raw', 'ed25519']).optional(),
}).strict();

const SignTypedData = z.object({
  address: z.string().min(1).max(128),
  typedData: z.unknown(),
  chainId: z.number().int().positive().optional(),
}).strict();

// Core signs a caller-supplied 32-byte digest verbatim (no keccak/prefix).
const SignDigest = z.object({
  address: z.string().min(1).max(128),
  digest: z.string().regex(/^0x[0-9a-f]{64}$/, 'digest must be a lowercase 0x-hex 32-byte value'),
}).strict();

// Generous cap; a Solana message is ~1.2 KB. Core has no upper bound, so the
// endpoint imposes one — an unbounded signable payload is a DoS surface.
const MAX_SIGN_BYTES = 16 * 1024;
const SignBytes = z.object({
  address: z.string().min(1).max(128),
  message: z.string().min(1),
  encoding: z.enum(['hex', 'base64']).optional(),
}).strict();

/** One EIP-712 struct field. Loose: core accepts a field carrying extra keys. */
const Eip712Field = z.looseObject({ name: z.string().min(1), type: z.string().min(1) });

/**
 * The eth_signTypedData_v4 envelope, pinned only where core already refuses the
 * same payload. Every shape rejected here is one core rejects too — this names
 * those 400s, it does not add any.
 *
 * `domain` is checked for presence but never for shape: core deliberately signs
 * a domain given as an array, a number or a boolean, because every other
 * implementation signs them identically and refusing them would break callers.
 */
const Eip712Payload = z.looseObject({
  domain: z.unknown(),
  types: z.record(z.string(), z.array(Eip712Field)),
  primaryType: z.string().min(1),
  message: z.looseObject({}),
});

/**
 * The chain a typed-data domain names, in the three forms core normalizes
 * identically: a number, a decimal string, or a hex string.
 *
 * Returns undefined for everything else — including a domain that is not a
 * plain object, which core still signs. An unreadable chain id is left to core
 * rather than guessed at, so this can only ever refuse a genuine disagreement.
 */
function declaredChainId(domain: unknown): number | undefined {
  if (domain === null || typeof domain !== 'object' || Array.isArray(domain)) return undefined;
  const value: unknown = (domain as Record<string, unknown>).chainId;

  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value !== 'string') return undefined;

  const text = value.trim();
  // Wide enough for a 256-bit chain id, which parses as unsafe and is ignored.
  if (text.length === 0 || text.length > 66) return undefined;
  const parsed = /^0[xX][0-9a-fA-F]+$/.test(text)
    ? Number.parseInt(text.slice(2), 16)
    : /^[0-9]+$/.test(text)
      ? Number.parseInt(text, 10)
      : Number.NaN;
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * Signing.
 *
 * Addresses are resolved inside the workspace by public key, so callers do not
 * have to walk account -> wallet -> address. Resolution is scoped to the
 * session's own workspace, so one tenant can never sign with another's key.
 */
@Controller('sign')
@UseGuards(WorkspaceGuard, ScopesGuard, AccountScopeGuard, WalletScopeGuard)
@RequireScopes('sign')
export class SignController {
  private readonly logger = new Logger(SignController.name);

  constructor(private readonly sessions: SessionRegistry) {}

  @Post('message')
  @HttpCode(200)
  async message(
    @CurrentSession() session: Session,
    @Body() body: unknown,
  ): Promise<{ address: string; signature: string; messageHash?: string }> {
    const parsed = SignMessage.safeParse(body);
    if (!parsed.success) {
      throw new TeeError(
        'TEE_INVALID_BODY',
        invalidBodyMessage('body must be { address, message, encoding? }', parsed.error, body),
      );
    }

    const address = await this.resolve(session, parsed.data.address);

    if (parsed.data.encoding) {
      const out = address.signMessageEncoded(parsed.data.message, parsed.data.encoding);
      return { address: String(address.publicKey), ...out };
    }
    return {
      address: String(address.publicKey),
      signature: address.signMessage(parsed.data.message),
    };
  }

  @Post('typed-data')
  @HttpCode(200)
  async typedData(
    @CurrentSession() session: Session,
    @Body() body: unknown,
  ): Promise<{ address: string; signature: string; domainSeparator: string; structHash: string }> {
    const parsed = SignTypedData.safeParse(body);
    if (!parsed.success) {
      throw new TeeError(
        'TEE_INVALID_BODY',
        invalidBodyMessage('body must be { address, typedData, chainId? }', parsed.error, body),
      );
    }

    const address = await this.resolve(session, parsed.data.address);
    if (address.vm !== 'evm') {
      throw new TeeError('TEE_UNSUPPORTED_FOR_KIND', 'typed-data signing is EVM only');
    }

    const payload = Eip712Payload.safeParse(parsed.data.typedData);
    if (!payload.success) {
      throw new TeeError(
        'TEE_INVALID_BODY',
        'typedData must be an EIP-712 object with domain, types, primaryType and message',
      );
    }

    // The struct being signed has to exist. Matching is exact and
    // case-sensitive, and the name is never echoed back: it is caller-supplied
    // and bounded only by the envelope.
    if (!Object.prototype.hasOwnProperty.call(payload.data.types, payload.data.primaryType)) {
      throw new TeeError('TEE_INVALID_BODY', 'primaryType must name one of the structs in types');
    }
    assertTypedDataBounds(parsed.data.typedData as TypedDataInput);

    // Falls back to the address's own network rather than defaulting to a
    // chain the caller never named — a signed transaction is a bearer
    // instrument, and 2.4.1 removed the silent mainnet default for exactly
    // this reason.
    const chainId = parsed.data.chainId ?? Number(address.network.chainId);

    // A domain that names a different chain than the one being signed for is a
    // contradiction in the request, and core refuses it with the same opaque
    // 400 it uses for every other malformed payload. Say which two disagree.
    const declared = declaredChainId(payload.data.domain);
    if (declared !== undefined && Number.isSafeInteger(chainId) && declared !== chainId) {
      throw new TeeError(
        'TEE_CHAIN_ID_MISMATCH',
        `typedData.domain.chainId ${declared} does not match the signing chain ${chainId}`,
      );
    }

    // Core is handed the caller's own object, never the parsed copy: validation
    // here is a gate, and a normalized value would change the signed bytes.
    const out = address.signTypedData(parsed.data.typedData, chainId);
    return { address: String(address.publicKey), ...out };
  }

  /**
   * Raw secp256k1 signature over a caller-supplied 32-byte digest (EVM). No
   * keccak, no EIP-191 prefix: the caller RLP-encodes and hashes the tx, we
   * sign the digest, they broadcast. `recovery` is the yParity — build the
   * tx-type `v` from it (yParity for typed txs, 35 + 2·chainId + recovery for
   * legacy EIP-155).
   */
  @Post('digest')
  @HttpCode(200)
  async digest(
    @CurrentSession() session: Session,
    @Body() body: unknown,
  ): Promise<{ address: string; r: string; s: string; recovery: number; signature: string }> {
    const parsed = SignDigest.safeParse(body);
    if (!parsed.success) {
      throw new TeeError(
        'TEE_INVALID_BODY',
        invalidBodyMessage('body must be { address, digest }', parsed.error, body),
      );
    }
    const address = await this.resolve(session, parsed.data.address);
    if (address.vm !== 'evm') {
      throw new TeeError('TEE_UNSUPPORTED_FOR_KIND', 'digest signing is EVM (secp256k1) only');
    }
    const out = address.signDigest(parsed.data.digest);
    return {
      address: String(address.publicKey),
      r: out.r,
      s: out.s,
      recovery: out.recovery,
      signature: out.signature,
    };
  }

  /**
   * Raw ed25519 signature over caller-supplied bytes (SVM). Signs the exact
   * bytes verbatim: the caller compiles the Solana message, we sign it, they
   * attach the signature and broadcast. `message` is lowercase 0x-hex by
   * default, or base64 with `encoding: "base64"`.
   */
  @Post('bytes')
  @HttpCode(200)
  async bytes(
    @CurrentSession() session: Session,
    @Body() body: unknown,
  ): Promise<{ address: string; signature: string; signatureHex: string }> {
    const parsed = SignBytes.safeParse(body);
    if (!parsed.success) {
      throw new TeeError(
        'TEE_INVALID_BODY',
        invalidBodyMessage('body must be { address, message, encoding? }', parsed.error, body),
      );
    }
    const message = decodeSignBytesMessage(parsed.data.message, parsed.data.encoding);
    const address = await this.resolve(session, parsed.data.address);
    if (address.vm !== 'svm') {
      throw new TeeError('TEE_UNSUPPORTED_FOR_KIND', 'byte signing is SVM (ed25519) only');
    }
    const out = address.signBytes(message);
    return {
      address: String(address.publicKey),
      signature: out.signature,
      signatureHex: out.signatureHex,
    };
  }

  /**
   * Find an address by public key within this session's workspace, unlocking
   * its account lazily. `filter` searches the whole workspace, so the owning
   * account is resolved from the hit and then unlocked through the registry —
   * that keeps own-password accounts behind their 423.
   */
  private async resolve(session: Session, publicKey: string): Promise<Address> {
    const indexed = lookupSigner(session.handle, publicKey);
    if (indexed) {
      await this.sessions.requireAccount(session, String(indexed._wallet._account.slug));
      return indexed;
    }
    const found = session.handle.filter(publicKey, 'Address');
    if (!found) {
      throw new TeeError('TEE_ACCOUNT_NOT_FOUND', `address "${publicKey}" not found`);
    }

    const owner = session.handle.accounts.find((a) =>
      a.wallets.some((w) => w.addresses.some((addr) => addr.publicKey === found.publicKey)),
    );
    if (!owner) {
      throw new TeeError('TEE_ACCOUNT_NOT_FOUND', `address "${publicKey}" has no account`);
    }

    if (rememberSigner(session.handle, found)) {
      this.logger.warn(`signer index lacked an address in ${session.tenantId}/${session.workspaceSlug}`);
    }
    await this.sessions.requireAccount(session, String(owner.slug));
    return found;
  }
}

/**
 * The exact bytes core signs. 0x-hex passes straight through; base64 is decoded
 * to bytes. Both directions are strict: the "deadbeef is valid hex AND base64"
 * ambiguity is why core refuses to guess, so the caller names the encoding and
 * a lenient base64 round-trip that does not match is rejected rather than signed.
 */
function decodeSignBytesMessage(
  message: string,
  encoding: 'hex' | 'base64' | undefined,
): Uint8Array | string {
  if ((encoding ?? 'hex') === 'hex') {
    if (!/^0x[0-9a-f]*$/.test(message) || message.length % 2 !== 0) {
      throw new TeeError('TEE_INVALID_BODY', 'message must be lowercase 0x-hex of whole bytes');
    }
    assertSignBytesLength((message.length - 2) / 2);
    return message;
  }
  const decoded = Buffer.from(message, 'base64');
  if (decoded.toString('base64').replace(/=+$/, '') !== message.replace(/=+$/, '')) {
    throw new TeeError('TEE_INVALID_BODY', 'message is not valid base64');
  }
  assertSignBytesLength(decoded.length);
  return decoded;
}

function assertSignBytesLength(byteLength: number): void {
  if (byteLength === 0) {
    throw new TeeError('TEE_INVALID_BODY', 'message must be at least one byte');
  }
  if (byteLength > MAX_SIGN_BYTES) {
    throw new TeeError('TEE_INVALID_BODY', `message exceeds the ${MAX_SIGN_BYTES}-byte limit`);
  }
}
