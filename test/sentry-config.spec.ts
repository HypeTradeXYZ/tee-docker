import * as Sentry from '@sentry/nestjs';
import { configureSentry, parseSentryDsn, SentryConfigError } from '../src/observability/sentry-config';

describe('parseSentryDsn', () => {
  it.each([
    'https://publickey@sentry.example.com/42',
    'http://publickey@127.0.0.1:9000/7',
    '  https://publickey@sentry.example.com/api/42  ',
  ])('accepts %p', (dsn) => {
    expect(parseSentryDsn(dsn)).toBe(dsn.trim());
  });

  it.each([
    'not-a-dsn',
    'ftp://publickey@sentry.example.com/42',
    'https://sentry.example.com/42',
    'https://publickey@sentry.example.com/project',
    'https://publickey@sentry.example.com/42?debug=1',
    'https://publickey@sentry.example.com/42#frag',
  ])('refuses %p without echoing it', (dsn) => {
    let caught: unknown;
    try {
      parseSentryDsn(dsn);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SentryConfigError);
    expect((caught as Error).message).not.toContain('publickey');
    expect((caught as Error).message).not.toContain(dsn.trim());
  });
});

describe('configureSentry', () => {
  it.each([undefined, '', '   '])('never initialises the SDK when SENTRY_DSN is %p', (dsn) => {
    const env: NodeJS.ProcessEnv = dsn === undefined ? {} : { SENTRY_DSN: dsn };
    expect(configureSentry(env)).toEqual({ enabled: false });
    expect(Sentry.getClient()).toBeUndefined();
  });

  it('reports a malformed DSN as a config error and still never initialises the SDK', () => {
    const setup = configureSentry({ SENTRY_DSN: 'https://publickey@sentry.example.com/not-a-number' });
    expect(setup.enabled).toBe(false);
    expect(setup.error).toBeInstanceOf(SentryConfigError);
    expect(setup.error?.message).not.toContain('publickey');
    expect(Sentry.getClient()).toBeUndefined();
  });

  it('initialises the locked-down client and neutralises tracing switches in the environment', async () => {
    const env: NodeJS.ProcessEnv = {
      SENTRY_DSN: 'http://publickey@127.0.0.1:9/7',
      SENTRY_TRACES_SAMPLE_RATE: '1',
      SENTRY_SPOTLIGHT: 'true',
      SENTRY_DEBUG: 'true',
      NODE_ENV: 'test',
    };
    expect(configureSentry(env)).toEqual({ enabled: true });
    expect(env.SENTRY_TRACES_SAMPLE_RATE).toBeUndefined();
    expect(env.SENTRY_SPOTLIGHT).toBeUndefined();
    expect(env.SENTRY_DEBUG).toBeUndefined();

    const client = Sentry.getClient();
    const options = client?.getOptions() as Sentry.NodeOptions | undefined;
    expect(options?.tracesSampleRate ?? null).toBeNull();
    expect(options?.sendClientReports).toBe(false);
    expect(options?.includeLocalVariables).toBe(false);
    for (const dropped of ['OnUncaughtException', 'OnUnhandledRejection', 'ContextLines', 'Console', 'LocalVariablesAsync', 'Modules', 'Express', 'WorkerThreads', 'ProcessSession', 'ChildProcess']) {
      expect(client?.getIntegrationByName(dropped)).toBeUndefined();
    }
    expect(client?.getIntegrationByName('Http')).toBeDefined();
    expect(client?.getIntegrationByName('LinkedErrors')).toBeDefined();
    expect(process.listenerCount('uncaughtException')).toBe(0);
    await Sentry.close(1000);
  });
});
