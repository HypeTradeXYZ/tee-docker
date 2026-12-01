// Fatal path: lock every decrypted handle first, report second, exit last, all under a hard watchdog; a stop signal arms the same path as a deadline.
import { Logger, type INestApplication } from '@nestjs/common';
import { ActivityLog } from './observability/activity-log.service';
import { reportFatal } from './observability/sentry-report';
import { SessionRegistry } from './session/session.registry';

export type FatalEvent = 'unhandledRejection' | 'uncaughtException' | 'shutdownDeadline';
export type StopSignal = 'SIGTERM' | 'SIGINT';

export interface FatalProcess {
  on(event: 'unhandledRejection' | 'uncaughtException', listener: (value: unknown) => void): unknown;
  once(event: StopSignal, listener: () => void): unknown;
  exit(code: number): void;
}

/** Graceful shutdown gets this long before the fatal path takes over; with the lock budget and watchdog it fits a 60 s stop grace. */
export const SHUTDOWN_DEADLINE_MS = 20_000;
export const LOCK_BUDGET_MS = 5_000;
const WATCHDOG_MS = 10_000;

/** Total, and never a full stack: this string is logged during a crash. */
export function describeFatal(value: unknown): string {
  try {
    if (value instanceof Error) return `${value.name}: ${value.message}`;
    return typeof value === 'string' ? value : Object.prototype.toString.call(value);
  } catch {
    return 'unprintable value';
  }
}

/** Locks key material on a fatal error before anything waits on the network; a stop signal only arms the deadline, `once` so Nest's re-raised signal still exits, and ref'd so a wedged drain cannot exit holding the state lock. */
export function installFatalHandlers(app: INestApplication, target: FatalProcess = process): void {
  const log = new Logger('fatal');
  let exiting = false;
  let deadline: NodeJS.Timeout | undefined;

  const die = (event: FatalEvent, reason: unknown): void => {
    if (exiting) return;
    exiting = true;
    setTimeout(() => target.exit(1), WATCHDOG_MS).unref();
    try {
      log.error(`${event}: ${describeFatal(reason)}`);
      try {
        app.get(ActivityLog).flushToDisk(event);
      } catch {
        log.error('activity flush failed during fatal exit');
      }
      let lockFailures = 0;
      void app
        .get(SessionRegistry)
        .lockAllHandlesBestEffort(LOCK_BUDGET_MS)
        .then((failures) => {
          lockFailures = failures.length;
          for (const failure of failures) log.error(`lock failed: ${describeFatal(failure)}`);
        })
        .catch(() => undefined)
        .then(() => reportFatal(event, reason, lockFailures))
        .finally(() => {
          Logger.flush();
          target.exit(1);
        });
    } catch {
      Logger.flush();
      target.exit(1);
    }
  };

  const armDeadline = (): void => {
    if (deadline !== undefined) return;
    deadline = setTimeout(
      () => die('shutdownDeadline', new Error(`graceful shutdown did not finish within ${SHUTDOWN_DEADLINE_MS} ms`)),
      SHUTDOWN_DEADLINE_MS,
    );
  };

  target.on('unhandledRejection', (reason) => die('unhandledRejection', reason));
  target.on('uncaughtException', (error) => die('uncaughtException', error));
  target.once('SIGTERM', armDeadline);
  target.once('SIGINT', armDeadline);
}
