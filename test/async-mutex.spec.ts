import { AsyncMutex, KeyedMutex, QueueRefusal } from '../src/session/async-mutex';

describe('AsyncMutex', () => {
  it('serializes callers in arrival order and survives rejection', async () => {
    const mutex = new AsyncMutex();
    const events: string[] = [];
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = mutex.runExclusive(async () => {
      events.push('first-enter');
      await barrier;
      events.push('first-exit');
      throw new Error('probe');
    });
    const second = mutex.runExclusive(() => {
      events.push('second');
    });

    await Promise.resolve();
    expect(events).toEqual(['first-enter']);
    release();
    await expect(first).rejects.toThrow('probe');
    await second;
    expect(events).toEqual(['first-enter', 'first-exit', 'second']);
  });
});

describe('AsyncMutex queue limits', () => {
  function held(mutex: AsyncMutex): { release: () => void; done: Promise<void> } {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { release, done: mutex.runExclusive(() => barrier) };
  }
  const refusal = (reason: string) => expect.objectContaining({ name: 'Error', reason });

  it('refuses a waiter past the queue cap without enqueuing it', async () => {
    const mutex = new AsyncMutex();
    const holder = held(mutex);
    const queued = mutex.runExclusive(() => 'queued', { maxWaiting: 1 });
    await expect(mutex.runExclusive(() => 'extra', { maxWaiting: 1 })).rejects.toEqual(refusal('queue_full'));
    expect(mutex.waiting).toBe(1);
    holder.release();
    await expect(queued).resolves.toBe('queued');
    expect(mutex.waiting).toBe(0);
  });

  it('gives up after its wait without running, and the next waiter still runs in order', async () => {
    const mutex = new AsyncMutex();
    const holder = held(mutex);
    const ran: string[] = [];
    const late = mutex.runExclusive(() => ran.push('late'), { waitMs: 10 });
    const next = mutex.runExclusive(() => ran.push('next'));
    await expect(late).rejects.toBeInstanceOf(QueueRefusal);
    await expect(late).rejects.toEqual(refusal('wait_timeout'));
    holder.release();
    await next;
    expect(ran).toEqual(['next']);
  });

  it('skips a waiter whose signal aborts before its turn, and never interrupts one that started', async () => {
    const mutex = new AsyncMutex();
    const holder = held(mutex);
    const client = new AbortController();
    const ran: string[] = [];
    const dropped = mutex.runExclusive(() => ran.push('dropped'), { signal: client.signal });
    client.abort('client_closed');
    await expect(dropped).rejects.toEqual(refusal('client_closed'));

    const draining = new AbortController();
    let finish!: () => void;
    holder.release();
    const started = mutex.runExclusive(
      () => new Promise<string>((resolve) => {
        finish = () => resolve('finished');
      }),
      { signal: draining.signal },
    );
    await new Promise((resolve) => setImmediate(resolve));
    draining.abort('shutting_down');
    finish();
    await expect(started).resolves.toBe('finished');
    expect(ran).toEqual([]);
  });

  it('never refuses a waiter that passes no limits', async () => {
    const mutex = new AsyncMutex();
    const holder = held(mutex);
    const waiters = Array.from({ length: 5 }, (_, i) => mutex.runExclusive(() => i));
    holder.release();
    await expect(Promise.all(waiters)).resolves.toEqual([0, 1, 2, 3, 4]);
  });
});

describe('KeyedMutex', () => {
  it('serializes one key while allowing different keys to progress', async () => {
    const mutex = new KeyedMutex();
    const events: string[] = [];
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });

    const a1 = mutex.runExclusive('a', async () => {
      events.push('a1');
      await barrier;
    });
    const a2 = mutex.runExclusive('a', () => events.push('a2'));
    const b = mutex.runExclusive('b', () => events.push('b'));

    await Promise.resolve();
    await b;
    expect(events).toEqual(['a1', 'b']);
    release();
    await Promise.all([a1, a2]);
    expect(events).toEqual(['a1', 'b', 'a2']);
  });
});
