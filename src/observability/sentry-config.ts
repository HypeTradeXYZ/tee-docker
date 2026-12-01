// Sentry bootstrap: DSN validation and the locked-down client options; the SDK is initialised only when SENTRY_DSN is set.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as Sentry from '@sentry/nestjs';
import { ALLOWED_HEADERS, scrubBreadcrumb, scrubEvent } from './sentry-scrub';

const DROPPED_INTEGRATIONS: ReadonlySet<string> = new Set([
  'OnUncaughtException', 'OnUnhandledRejection', 'ContextLines', 'Console', 'LocalVariables', 'LocalVariablesAsync',
  'Modules', 'Express', 'Nest', 'Fastify', 'Hapi', 'Hono', 'Koa', 'Nitro', 'WorkerThreads', 'ProcessSession',
  'ChildProcess', 'SpanStreaming',
]);

const NEUTRALISED_ENV: readonly string[] = [
  'SENTRY_TRACES_SAMPLE_RATE', 'SENTRY_TRACE_LIFECYCLE', 'SENTRY_TRACE', 'SENTRY_BAGGAGE', 'SENTRY_SPOTLIGHT',
  'SENTRY_DEBUG', 'TRACING_DUMP', 'TRACING_DUMP_DIR',
];

export interface SentrySetup {
  readonly enabled: boolean;
  readonly error?: Error;
}

/** Thrown for a SENTRY_DSN that is set but unusable; the message never echoes the value. */
export class SentryConfigError extends Error {
  constructor() {
    super('SENTRY_DSN is set but is not a valid Sentry DSN');
    this.name = 'SentryConfigError';
  }
}

/** Validate a DSN without the SDK, which would otherwise print the full value to stderr and silently disable itself. */
export function parseSentryDsn(raw: string): string {
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SentryConfigError();
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new SentryConfigError();
  if (!url.username || url.search || url.hash) throw new SentryConfigError();
  const project = url.pathname.split('/').filter(Boolean).at(-1);
  if (!project || !/^\d+$/.test(project)) throw new SentryConfigError();
  return value;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function packageVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(resolve(__dirname, '..', '..', 'package.json'), 'utf8')) as { version?: unknown };
    return typeof manifest.version === 'string' ? manifest.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The complete client options; exported so tests can initialise against a local fake ingest. */
export function sentryOptions(dsn: string, env: NodeJS.ProcessEnv): Sentry.NodeOptions {
  return {
    dsn,
    environment: nonEmpty(env.SENTRY_ENVIRONMENT) ?? nonEmpty(env.NODE_ENV) ?? 'development',
    release: nonEmpty(env.SENTRY_RELEASE) ?? `tee-docker@${packageVersion()}`,
    debug: false,
    spotlight: false,
    includeServerName: false,
    sendClientReports: false,
    enableRuntimeChannelInjection: false,
    includeLocalVariables: false,
    tracesSampleRate: null as unknown as number,
    maxBreadcrumbs: 50,
    dataCollection: {
      httpBodies: [],
      httpHeaders: { allow: [...ALLOWED_HEADERS] },
      urlQueryParams: false,
      cookies: false,
      userInfo: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    integrations: (defaults) => defaults
      .filter((integration) => !DROPPED_INTEGRATIONS.has(integration.name))
      .map((integration) => (integration.name === 'Http' ? Sentry.httpIntegration({ sessions: false }) : integration)),
    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
    beforeSendLog: () => null,
  };
}

/** Initialise Sentry from the environment once; absent DSN means the SDK is never initialised at all. */
export function configureSentry(env: NodeJS.ProcessEnv = process.env): SentrySetup {
  const raw = env.SENTRY_DSN;
  if (raw === undefined || raw.trim() === '') return { enabled: false };
  let dsn: string;
  try {
    dsn = parseSentryDsn(raw);
  } catch (error) {
    return { enabled: false, error: error instanceof Error ? error : new SentryConfigError() };
  }
  for (const key of NEUTRALISED_ENV) delete env[key];
  Sentry.init(sentryOptions(dsn, env));
  return { enabled: Sentry.isEnabled() };
}
