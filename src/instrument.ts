// Must be main.ts's first import: loads env files, then initialises error reporting before Nest or Express load.
import { loadEnvFiles, type LoadedEnv } from './config/env';
import { configureSentry, type SentrySetup } from './observability/sentry-config';

export const loadedEnv: LoadedEnv = loadEnvFiles();
export const sentrySetup: SentrySetup = configureSentry(process.env);
