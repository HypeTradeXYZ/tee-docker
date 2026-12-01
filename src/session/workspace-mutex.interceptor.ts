import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ServerResponse } from 'node:http';
import { from, lastValueFrom, type Observable } from 'rxjs';
import type { AppRequest } from '../common/http';
import { ShutdownState } from '../health/shutdown.state';
import { SessionRegistry } from './session.registry';

const SKIP_WORKSPACE_MUTEX = 'tee:skip-workspace-mutex';

/** Lifecycle routes coordinate inside SessionRegistry and must not hold the core mutex. */
export const SkipWorkspaceMutex = () => SetMetadata(SKIP_WORKSPACE_MUTEX, true);

/** Serializes every core-backed HTTP handler on its singleton workspace handle, in a bounded queue that drops requests whose client left before their turn. */
@Injectable()
export class WorkspaceMutexInterceptor implements NestInterceptor {
  constructor(
    private readonly sessions: SessionRegistry,
    private readonly reflector: Reflector,
    private readonly lifecycle: ShutdownState,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const skip = this.reflector.getAllAndOverride<boolean | undefined>(SKIP_WORKSPACE_MUTEX, [
      context.getHandler(),
      context.getClass(),
    ]);
    const http = context.switchToHttp();
    const session = http.getRequest<AppRequest>().session;
    if (!session || skip === true) return next.handle();

    const res = http.getResponse<ServerResponse>();
    const client = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) client.abort('client_closed');
    };
    res.once('close', onClose);
    if (res.closed && !res.writableEnded) client.abort('client_closed');
    const signal = AbortSignal.any([client.signal, this.lifecycle.drainSignal]);
    return from(
      this.sessions
        .withRequest(session, () => lastValueFrom(next.handle()), signal)
        .finally(() => res.off('close', onClose)),
    );
  }
}
