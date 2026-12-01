import { loadedEnv, sentrySetup } from './instrument';
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from './app.module';
import type { Server } from 'node:http';
import { installRequestIdMiddleware } from './common/request-id.middleware';
import { installHttpDrain, KEEP_ALIVE_TIMEOUT_MS } from './common/http-drain';
import { installCors } from './common/cors';
import { OperatorConfigService } from './config/operator-config.service';
import { takeHeldServiceState } from './config/config.module';
import { describeFatal, installFatalHandlers } from './fatal-handlers';
import { reportBootFailure } from './observability/sentry-report';

// Held so a failed boot can still release the ledger's process lock: without
// it the next start fails closed on a lock this process left behind.
let booted: INestApplication | undefined;

async function bootstrap(): Promise<void> {
  if (sentrySetup.error) throw sentrySetup.error;
  const loaded = loadedEnv;

  // abortOnError:false so a provider failure REJECTS this promise instead of
  // Nest exiting from inside create() — otherwise the deliberate message the
  // config loaders were written to produce never reaches the catch below.
  const app = await NestFactory.create(AppModule, { bufferLogs: true, abortOnError: false });
  booted = app;
  installFatalHandlers(app);
  installRequestIdMiddleware(app);
  installHttpDrain(app);
  installCors(app, app.get(OperatorConfigService).all.flatMap((tenant) => tenant.origins));
  app.setGlobalPrefix('v1');
  app.enableShutdownHooks();

  const port = Number(process.env.PORT ?? 3000);
  (app.getHttpServer() as Server).keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  await app.listen(port);

  // Port and env-file names only — no filesystem locations in startup output.
  const log = new Logger('bootstrap');
  log.log(`env files loaded: ${loaded.files.length ? loaded.files.join(', ') : 'none'}`);
  log.log(`error reporting: ${sentrySetup.enabled ? 'enabled' : 'disabled'}`);
  log.log(`tee-docker listening on :${port}`);
}

bootstrap().catch(async (err: unknown) => {
  // A boot failure is deliberate and already described; surfacing it as an
  // unhandled rejection would bury that message under a stack trace.
  new Logger('bootstrap').fatal(describeFatal(err));
  // A half-started process may already hold the ledger lock. Releasing it is
  // what makes the next start possible; there is no owner left to hold it for.
  //
  // `booted` is only set AFTER NestFactory.create resolves, but the lock is
  // taken by ConfigModule's factory DURING it — so every ordinary boot failure
  // (a short HMAC key, an invalid limit, an unreadable tenants.json) lands here
  // with `booted` undefined. Fall back to the state service this process
  // published, or the lock survives a config typo and blocks the next start.
  try {
    if (booted) await booted.close();
    else await takeHeldServiceState()?.close();
  } catch {
    // Already reported; the exit below is what matters.
  }
  await reportBootFailure(err);
  // bufferLogs holds everything until a successful listen, so without this an
  // operator gets exit code 1 and no output at all.
  Logger.flush();
  process.exit(1);
});
