// Graceful drain: once shutdown begins, responses close their connection and idle keep-alive sockets are reaped, so close() never waits out the keep-alive timeout.
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { ShutdownState } from '../health/shutdown.state';

/** Longer than the proxy's 90 s idle timeout, so the proxy never reuses a socket Node is already closing. */
export const KEEP_ALIVE_TIMEOUT_MS = 95_000;
const IDLE_REAP_INTERVAL_MS = 250;

/** Install before app.init()/listen(), alongside the request-id middleware. */
export function installHttpDrain(app: Pick<INestApplication, 'use' | 'get' | 'getHttpServer'>): void {
  const lifecycle = app.get(ShutdownState);
  app.use((_req: Request, res: Response, next: NextFunction) => {
    lifecycle.admit(res);
    next();
  });
  lifecycle.onDrain(() => {
    const server = app.getHttpServer() as Server;
    const reaper = setInterval(() => server.closeIdleConnections(), IDLE_REAP_INTERVAL_MS);
    reaper.unref();
    server.once('close', () => clearInterval(reaper));
  });
}
