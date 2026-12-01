import { BeforeApplicationShutdown, Injectable } from '@nestjs/common';
import type { ServerResponse } from 'node:http';

/**
 * Tracks whether graceful shutdown has begun. Flipped in beforeApplicationShutdown
 * so it leads the session registry's own gate — the health probe then reports the
 * shutdown before the first mint starts failing, instead of staying 200 forever.
 */
@Injectable()
export class ShutdownState implements BeforeApplicationShutdown {
  #shuttingDown = false;
  readonly #inFlight = new Set<ServerResponse>();
  readonly #drainHooks: (() => void)[] = [];
  readonly #drain = new AbortController();

  beforeApplicationShutdown(): void {
    this.#shuttingDown = true;
    this.#drain.abort('shutting_down');
    for (const res of this.#inFlight) closeConnectionAfter(res);
    for (const hook of this.#drainHooks.splice(0)) hook();
  }

  get drainSignal(): AbortSignal {
    return this.#drain.signal;
  }

  isShuttingDown(): boolean {
    return this.#shuttingDown;
  }

  /** Admit a response: tracked while serving, so a shutdown can close its connection after it; closed at once while draining. */
  admit(res: ServerResponse): void {
    if (this.#shuttingDown) {
      closeConnectionAfter(res);
      return;
    }
    this.#inFlight.add(res);
    res.once('close', () => this.#inFlight.delete(res));
  }

  /** Run a hook once draining begins (immediately when it already has). */
  onDrain(hook: () => void): void {
    if (this.#shuttingDown) hook();
    else this.#drainHooks.push(hook);
  }
}

function closeConnectionAfter(res: ServerResponse): void {
  if (!res.headersSent) res.setHeader('connection', 'close');
}
