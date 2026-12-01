import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Logger } from '@nestjs/common';
import { OperatorConfigService } from '../src/config/operator-config.service';
import type { Paths } from '../src/config/paths';
import { TenantsConfigSchema, unknownTenantConfigKeys } from '../src/config/schemas';

/**
 * The example is a template someone copies verbatim, so it has to start.
 * These tests cover the schema layer only — see the note on the first case.
 *
 * It previously shipped a REPLACE_ME marker in `exportPublicKey`, which fails
 * the X25519 format check — a first-time self-hoster who copied it and edited
 * only the credentials got a service that refused to boot, reporting a key
 * format problem rather than an unedited placeholder.
 */
describe('config/tenants.example.json', () => {
  const raw = JSON.parse(
    readFileSync(join(__dirname, '..', 'config', 'tenants.example.json'), 'utf8'),
  );

  /**
   * Parsing is not booting. This proves the schema layer only: a file that
   * passes here can still fail closed at startup on other checks, such as the
   * KDF readiness probe or storage permissions.
   */
  it('parses as shipped', () => {
    expect(TenantsConfigSchema.safeParse({ tenants: raw.tenants }).success).toBe(true);
  });

  /**
   * The marker is kept under `_exportPublicKey` so it stays visible to whoever
   * edits the file while the schema ignores it. That rests on TenantSchema not
   * being `.strict()`. If anyone makes it strict, fail here rather than in a
   * self-hoster's first boot.
   */
  it('ignores the underscore-prefixed marker instead of rejecting it', () => {
    const parsed = TenantsConfigSchema.safeParse({ tenants: raw.tenants });
    if (!parsed.success) throw new Error('example must parse');
    expect(parsed.data.tenants[0]).not.toHaveProperty('_exportPublicKey');
    expect(parsed.data.tenants[0]).not.toHaveProperty('exportPublicKey');
  });
});

describe('unknown tenant config keys', () => {
  const tenant = {
    id: 'acme',
    apiKey: 'ak_test_0123456789abcdef',
    secretHash: '0'.repeat(64),
    limits: { maxWorkspaces: 2, maxWallets: 10 },
  };

  it('names a misspelled key at every level and skips underscore-prefixed markers', () => {
    const raw = {
      _comment: ['kept'],
      tenant: 'stray',
      tenants: [{
        ...tenant,
        _origins: ['https://app.example.com'],
        orgins: ['https://app.example.com'],
        limits: { ...tenant.limits, maxUnlockedWorkspace: 4 },
        ttl: { workspaceIdleSecs: 60 },
      }],
    };
    expect(unknownTenantConfigKeys(raw)).toEqual([
      'tenant',
      'tenants.0.orgins',
      'tenants.0.limits.maxUnlockedWorkspace',
      'tenants.0.ttl.workspaceIdleSecs',
    ]);
    expect(TenantsConfigSchema.safeParse(raw).success).toBe(true);
  });

  it('finds none in the shipped example', () => {
    const example = JSON.parse(readFileSync(join(__dirname, '..', 'config', 'tenants.example.json'), 'utf8'));
    expect(unknownTenantConfigKeys(example)).toEqual([]);
  });

  it('warns about each ignored key at boot instead of refusing to start', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tenants-unknown-'));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const tenantsFile = join(dir, 'tenants.json');
      writeFileSync(tenantsFile, JSON.stringify({ tenants: [{ ...tenant, limits: { ...tenant.limits, maxWallet: 9 } }] }));
      const config = OperatorConfigService.fromFile({ tenantsFile } as Paths);
      expect(config.all).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith('tenants.json: ignoring unknown key tenants.0.limits.maxWallet; check its spelling');
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
