import { CoreAdmission, coreAdmissionConfigFromEnv } from '../src/session/core-admission';

describe('CoreAdmission', () => {
  afterEach(() => jest.useRealTimers());

  it('defaults to one permit and a five-second request wait, and rejects bad settings', () => {
    expect(coreAdmissionConfigFromEnv({})).toEqual({ permits: 1, waitMs: 5_000 });
    expect(() => coreAdmissionConfigFromEnv({ TEE_MAX_CONCURRENT_CORE_OPS: '0' })).toThrow('TEE_MAX_CONCURRENT_CORE_OPS');
    expect(() => coreAdmissionConfigFromEnv({ TEE_CORE_OP_WAIT_MS: 'soon' })).toThrow('TEE_CORE_OP_WAIT_MS');
  });

  it('admits up to its permits and then serves waiters in arrival order', async () => {
    const admission = new CoreAdmission({ permits: 1, waitMs: 60_000 });
    const first = await admission.acquire();
    const order: string[] = [];
    const second = admission.acquire().then((release) => { order.push('second'); return release; });
    const third = admission.acquire('background').then((release) => { order.push('third'); return release; });
    expect(admission.waiting).toBe(2);

    first();
    first();
    (await second)();
    (await third)();
    expect(order).toEqual(['second', 'third']);
    expect(admission.active).toBe(0);
  });

  it('refuses a request that waits too long with 503 core_busy, but lets a background job wait', async () => {
    jest.useFakeTimers();
    const admission = new CoreAdmission({ permits: 1, waitMs: 100 });
    const held = await admission.acquire();
    const request = admission.acquire('request');
    const background = admission.acquire('background');
    jest.advanceTimersByTime(101);

    await expect(request).rejects.toMatchObject({
      code: 'TEE_SERVICE_BUSY',
      details: { retryAfterSec: 2, reason: 'core_busy' },
    });
    held();
    await expect(background).resolves.toEqual(expect.any(Function));
  });

  it('refuses every waiter and any later acquire once closed', async () => {
    const admission = new CoreAdmission({ permits: 1, waitMs: 60_000 });
    const held = await admission.acquire();
    const waiting = admission.acquire('background');
    admission.close();
    await expect(waiting).rejects.toMatchObject({ details: { reason: 'shutting_down' } });
    await expect(admission.acquire()).rejects.toMatchObject({ details: { reason: 'shutting_down' } });
    held();
  });
});
