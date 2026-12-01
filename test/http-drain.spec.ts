import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { installHttpDrain, KEEP_ALIVE_TIMEOUT_MS } from '../src/common/http-drain';
import { ShutdownState } from '../src/health/shutdown.state';

/**
 * The graceful drain. Without it, Node's server.close() waits for every
 * keep-alive socket to go idle and time out, which is 95 s behind the proxy:
 * longer than the stop grace, so the process is SIGKILLed with the state lock
 * held. Raw sockets are used so each response's connection header is exact.
 */
describe('installHttpDrain', () => {
  let server: Server;
  let lifecycle: ShutdownState;
  let release: (() => void) | undefined;
  const sockets: Socket[] = [];

  beforeEach(async () => {
    lifecycle = new ShutdownState();
    type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;
    let middleware: Middleware | undefined;
    installHttpDrain({
      use: ((handler: Middleware) => {
        middleware = handler;
      }) as unknown as INestApplication['use'],
      get: (() => lifecycle) as unknown as INestApplication['get'],
      getHttpServer: () => server,
    });
    const route = (req: IncomingMessage, res: ServerResponse): void => {
      if (req.url === '/held') {
        release = () => res.end('done');
      } else if (req.url === '/streamed') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        release = () => res.end('done');
      } else {
        res.end('done');
      }
    };
    server = createServer((req, res) => middleware!(req, res, () => route(req, res)));
    server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    release = undefined;
    for (const socket of sockets.splice(0)) socket.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function open(): Promise<Socket> {
    const { port } = server.address() as { port: number };
    const socket = await new Promise<Socket>((resolve) => {
      const s = connect(port, '127.0.0.1', () => resolve(s));
    });
    sockets.push(socket);
    return socket;
  }

  /** Send one request and resolve with its connection header once the body has arrived. */
  function send(socket: Socket, path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      let buffer = '';
      const onData = (chunk: Buffer): void => {
        buffer += chunk.toString();
        if (/done(\r\n0\r\n\r\n)?$/.test(buffer)) {
          socket.off('data', onData);
          resolve(/\r\nconnection: ([a-z-]+)/i.exec(buffer)?.[1]?.toLowerCase() ?? 'none');
        }
      };
      socket.on('data', onData);
      socket.once('error', reject);
      socket.write(`GET ${path} HTTP/1.1\r\nHost: test\r\n\r\n`);
    });
  }

  const until = async (condition: () => boolean): Promise<void> => {
    while (!condition()) await new Promise((resolve) => setTimeout(resolve, 5));
  };

  /** Resolve with how long server.close() took, bounded well below the keep-alive timeout. */
  function closeServer(): Promise<number> {
    const started = Date.now();
    return new Promise((resolve) => {
      server.close(() => resolve(Date.now() - started));
      setTimeout(() => resolve(Number.POSITIVE_INFINITY), 3_000).unref();
    });
  }

  it('keeps connections alive while serving', async () => {
    const socket = await open();
    expect(await send(socket, '/fast')).toBe('keep-alive');
    expect(await send(socket, '/fast')).toBe('keep-alive');
  });

  it('closes the connection of a response still in flight when draining begins', async () => {
    const socket = await open();
    const response = send(socket, '/held');
    await until(() => release !== undefined);

    lifecycle.beforeApplicationShutdown();
    const closed = closeServer();
    release!();

    expect(await response).toBe('close');
    expect(await closed).toBeLessThan(2_000);
  });

  it('closes the connection of a request arriving on a kept-alive socket while draining', async () => {
    const socket = await open();
    expect(await send(socket, '/fast')).toBe('keep-alive');

    lifecycle.beforeApplicationShutdown();
    expect(await send(socket, '/fast')).toBe('close');
  });

  // Headers already on the wire cannot carry `connection: close`, so this
  // socket goes idle with keep-alive after the drain began; only the reaper
  // stops server.close() from waiting out the keep-alive timeout.
  it('reaps a socket whose response headers were sent before draining began', async () => {
    const socket = await open();
    const response = send(socket, '/streamed');
    await until(() => release !== undefined);

    lifecycle.beforeApplicationShutdown();
    const closed = closeServer();
    release!();

    expect(await response).toBe('keep-alive');
    expect(await closed).toBeLessThan(2_000);
  });
});
