// Fatal path: lock every decrypted handle first, report second, exit last, all under a hard watchdog.
import { Logger, type INestApplication } from '@nestjs/common';
import { ActivityLog } from './observability/activity-log.service';
import { reportFatal } from './observability/sentry-report';
import { SessionRegistry } from './session/session.registry';

export type FatalEvent = 'unhandledRejection' | 'uncaughtException';

export interface FatalProcess {
  on(event: FatalEvent, listener: (value: unknown) => void): unknown;
  exit(code: number): void;
}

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

/** Nest's shutdown hooks do not run on a fatal error, so key material is locked here before anything waits on the network. */
export function installFatalHandlers(app: INestApplication, target: FatalProcess = process): void {
  const log = new Logger('fatal');
  let exiting = false;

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
        .lockAllHandlesBestEffort()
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

  target.on('unhandledRejection', (reason) => die('unhandledRejection', reason));
  target.on('uncaughtException', (error) => die('uncaughtException', error));
}
