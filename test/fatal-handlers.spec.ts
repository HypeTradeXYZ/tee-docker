import { EventEmitter } from 'node:events';
import type { INestApplication } from '@nestjs/common';
import { ActivityLog } from '../src/observability/activity-log.service';
import { SessionRegistry } from '../src/session/session.registry';

jest.mock('../src/observability/sentry-report', () => ({ reportFatal: jest.fn() }));

import { installFatalHandlers, type FatalProcess } from '../src/fatal-handlers';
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
});
