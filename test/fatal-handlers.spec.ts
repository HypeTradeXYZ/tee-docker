import { EventEmitter } from 'node:events';
import type { INestApplication } from '@nestjs/common';
import { ActivityLog } from '../src/observability/activity-log.service';
import { SessionRegistry } from '../src/session/session.registry';

jest.mock('../src/observability/sentry-report', () => ({ reportFatal: jest.fn() }));

import {
  installFatalHandlers,
  LOCK_BUDGET_MS,
  SHUTDOWN_DEADLINE_MS,
  type FatalProcess,
} from '../src/fatal-handlers';
import { reportFatal } from '../src/observability/sentry-report';

const reportFatalMock = reportFatal as jest.MockedFunction<typeof reportFatal>;

interface Rig {
  readonly target: FatalProcess & EventEmitter;
  readonly order: string[];
  readonly exited: Promise<number>;
  readonly lock: jest.Mock;
}

function rig(lockResult: () => Promise<unknown[]>): Rig {
  const order: string[] = [];
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const emitter = new EventEmitter();
  const target = Object.assign(emitter, {
    exit: (code: number): void => {
      order.push('exit');
      resolveExit(code);
    },
  }) as FatalProcess & EventEmitter;
  const lock = jest.fn(async () => {
    const failures = await lockResult();
    order.push('locked');
    return failures;
  });
  const app = {
    get: (token: unknown) => {
      if (token === ActivityLog) return { flushToDisk: () => order.push('activity') };
      if (token === SessionRegistry) return { lockAllHandlesBestEffort: lock };
      throw new Error('unexpected provider');
    },
  } as unknown as INestApplication;
  reportFatalMock.mockImplementation(async () => {
    order.push('reported');
  });
  installFatalHandlers(app, target);
  return { target, order, exited, lock };
}

const later = <T>(value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), 20));

describe('installFatalHandlers', () => {
  beforeEach(() => {
    reportFatalMock.mockReset();
  });

  it('locks every handle before reporting, and reports before exiting', async () => {
    const reason = new Error('boom');
    const { target, order, exited } = rig(() => later([]));
    target.emit('uncaughtException', reason);
    expect(await exited).toBe(1);
    expect(order).toEqual(['activity', 'locked', 'reported', 'exit']);
    expect(reportFatalMock).toHaveBeenCalledWith('uncaughtException', reason, 0);
  });

  it('passes how many handles failed to lock', async () => {
    const { target, exited } = rig(() => later([new Error('a'), new Error('b')]));
    target.emit('unhandledRejection', 'reason');
    await exited;
    expect(reportFatalMock).toHaveBeenCalledWith('unhandledRejection', 'reason', 2);
  });

  it('still reports and exits when locking itself rejects', async () => {
    const { target, order, exited } = rig(() => Promise.reject(new Error('lock wedged')));
    target.emit('uncaughtException', new Error('boom'));
    expect(await exited).toBe(1);
    expect(order).toEqual(['activity', 'reported', 'exit']);
  });

  it('handles only the first fatal event', async () => {
    const { target, exited, lock } = rig(() => later([]));
    target.emit('uncaughtException', new Error('first'));
    target.emit('uncaughtException', new Error('second'));
    await exited;
    expect(lock).toHaveBeenCalledTimes(1);
    expect(reportFatalMock).toHaveBeenCalledTimes(1);
  });

  it('exits on the watchdog when reporting never settles', () => {
    jest.useFakeTimers();
    try {
      const { target, order } = rig(() => Promise.resolve([]));
      reportFatalMock.mockImplementation(() => new Promise<void>(() => undefined));
      target.emit('uncaughtException', new Error('boom'));
      jest.advanceTimersByTime(10_000);
      expect(order).toContain('exit');
    } finally {
      jest.useRealTimers();
    }
  });

  describe('shutdown deadline', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('waits out the graceful drain, then locks before exiting', async () => {
      const { target, order, exited, lock } = rig(() => Promise.resolve([]));
      target.emit('SIGTERM');
      await jest.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS - 1);
      expect(lock).not.toHaveBeenCalled();
      expect(order).toEqual([]);

      await jest.advanceTimersByTimeAsync(1);
      expect(await exited).toBe(1);
      expect(lock).toHaveBeenCalledWith(LOCK_BUDGET_MS);
      expect(order).toEqual(['activity', 'locked', 'reported', 'exit']);
      expect(reportFatalMock).toHaveBeenCalledWith('shutdownDeadline', expect.any(Error), 0);
    });

    // A persistent listener swallows the signal Nest re-raises after a clean
    // drain, and the process would then live on until the deadline kills it.
    it('drops its signal listener on the first signal, so a re-raised signal still terminates', () => {
      const { target } = rig(() => Promise.resolve([]));
      expect(target.listenerCount('SIGTERM')).toBe(1);
      target.emit('SIGTERM');
      expect(target.listenerCount('SIGTERM')).toBe(0);
    });

    it('arms one deadline however many stop signals arrive', async () => {
      const { target, order, lock } = rig(() => Promise.resolve([]));
      target.emit('SIGTERM');
      await jest.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS / 2);
      target.emit('SIGINT');
      await jest.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS / 2);
      expect(lock).toHaveBeenCalledTimes(1);
      // Stay short of the exit watchdog, which would exit a second time here.
      await jest.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS / 4);
      expect(lock).toHaveBeenCalledTimes(1);
      expect(order.filter((step) => step === 'exit')).toHaveLength(1);
    });

    it('runs the fatal path once when a fatal error lands during the drain', async () => {
      const { target, lock } = rig(() => Promise.resolve([]));
      target.emit('SIGTERM');
      target.emit('uncaughtException', new Error('boom'));
      await jest.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS);
      expect(lock).toHaveBeenCalledTimes(1);
      expect(reportFatalMock).toHaveBeenCalledTimes(1);
      expect(reportFatalMock).toHaveBeenCalledWith('uncaughtException', expect.any(Error), 0);
    });

    it('does nothing without a stop signal', async () => {
      const { lock } = rig(() => Promise.resolve([]));
      await jest.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS * 2);
      expect(lock).not.toHaveBeenCalled();
    });
  });
});
