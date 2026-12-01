// Last-line redaction for outbound error reports: every event and breadcrumb leaving for Sentry passes through here.
import { userInfo } from 'node:os';
import type { Breadcrumb, ErrorEvent, EventHint, StackFrame } from '@sentry/nestjs';
import { BIP39_ENGLISH } from './bip39-english';

const MAX_TEXT = 4096;
const MAX_DEPTH = 6;
const MAX_NODES = 2000;
const MNEMONIC_MIN_WORDS = 6;

export const CAPTURE_TAG = 'tee.capture';
export const ALLOWED_HEADERS: ReadonlySet<string> = new Set(['user-agent', 'content-type', 'x-request-id']);

const EXEMPT_TAGS: ReadonlySet<string> = new Set([CAPTURE_TAG, 'route', 'method', 'status', 'code', 'tenantId', 'site', 'event', 'requestId', 'lockFailures']);
const SYSTEM_USERS: ReadonlySet<string> = new Set(['root', 'node', 'app', 'nobody', 'www-data', 'daemon']);
const ALLOWED_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'example.com', 'example.org', 'example.net', 'test.com', 'localhost', 'anthropic.com',
  'noreply.github.com', 'users.noreply.github.com', 'your-company.com',
]);
const SENSITIVE_KEY = /pass(?:word|wd|phrase)?|pwd|secret|api[-_]?key|token|jwt|authori[sz]ation|cookie|mnemonic|seed|phrase|private[-_]?key|server[-_]?key|admin[-_]?key|hmac|inquiry[-_]?key|digest|credential|bearer/i;
const SHORT_SENSITIVE_KEYS: ReadonlySet<string> = new Set(['sk', 'pk', 'key']);

type Rule = readonly [RegExp, string | ((match: string, ...groups: string[]) => string)];

const RULES: readonly Rule[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<pem-private-key>'],
  [/\bhttps?:\/\/[0-9a-f]{16,}(?::[0-9a-f]+)?@[^\s/"'`]+\/\d+/gi, '<sentry-dsn>'],
  [/\b(postgres(?:ql)?|mongodb(?:\+srv)?|redis|rediss|mysql|amqps?):\/\/[^\s:@/]+:[^\s@/]+@/gi, '$1://<user>:<pass>@'],
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]+/g, '<jwt>'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <token>'],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, '<anthropic-key>'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '<openai-key>'],
  [/\b(?:ak|sk)_(?:live|test)_[A-Za-z0-9_-]{8,}/g, '<tenant-key>'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '<github-token>'],
  [/\bntn_[A-Za-z0-9]{20,}/g, '<notion-token>'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '<slack-token>'],
  [/\bclient-[A-Za-z0-9]{40,}/g, '<statsig-client-key>'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '<aws-key>'],
  [/\bx25519:[A-Za-z0-9+/=_-]{16,}/g, '<x25519>'],
  [/\b[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g, (match, domain) => (ALLOWED_EMAIL_DOMAINS.has(domain.toLowerCase()) ? match : 'user@example.com')],
  [/\b([0-9a-f]{8})-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, (_match, prefix) => `<uuid:${prefix.toLowerCase()}>`],
  [/\b(?:0x)?[0-9a-fA-F]{64,}\b/g, '<hex-secret>'],
  [/\[\s*\d{1,3}(?:\s*,\s*\d{1,3}){31,}\s*\]/g, '<byte-array-key>'],
  [/\b[1-9A-HJ-NP-Za-km-z]{86,90}\b/g, '<base58-secret>'],
  [/\b[1-9A-HJ-NP-Za-km-z]{43,44}\b/g, '<base58-key>'],
];

const PATH_RULE: Rule = [/(?<![\w.~-])\/(?:[^\s/'"`<>:;,()[\]{}]+\/)+[^\s/'"`<>:;,()[\]{}]*/g, '<path>'];

const USER_RULE: Rule | undefined = usernameRule();

function usernameRule(): Rule | undefined {
  try {
    const name = userInfo().username;
    if (name.length < 3 || SYSTEM_USERS.has(name.toLowerCase())) return undefined;
    return [new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), '<user>'];
  } catch {
    return undefined;
  }
}

function applyRule(text: string, [pattern, replacement]: Rule): string {
  return typeof replacement === 'string'
    ? text.replace(pattern, replacement)
    : text.replace(pattern, replacement as (substring: string, ...args: string[]) => string);
}

function redactMnemonics(text: string): string {
  const words = [...text.matchAll(/[A-Za-z]+/g)];
  const spans: Array<[number, number]> = [];
  let runStart = -1;
  let runCount = 0;
  let runEnd = -1;
  const close = (): void => {
    if (runCount >= MNEMONIC_MIN_WORDS) spans.push([runStart, runEnd]);
    runStart = -1;
    runCount = 0;
  };
  for (const match of words) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (BIP39_ENGLISH.has(match[0].toLowerCase())) {
      if (runCount === 0) runStart = start;
      runCount += 1;
      runEnd = end;
    } else {
      close();
    }
  }
  close();
  let out = text;
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const [start, end] = spans[i];
    out = `${out.slice(0, start)}<mnemonic>${out.slice(end)}`;
  }
  return out;
}

/** Redact one string. `paths` masks absolute filesystem paths, which must stay off for route templates. */
export function scrubText(input: string, options: { paths?: boolean } = {}): string {
  let text = input.length > MAX_TEXT ? `${input.slice(0, MAX_TEXT)}…[truncated]` : input;
  for (const rule of RULES) text = applyRule(text, rule);
  text = redactMnemonics(text);
  if (USER_RULE) text = applyRule(text, USER_RULE);
  if (options.paths !== false) text = applyRule(text, PATH_RULE);
  return text;
}

function sensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SHORT_SENSITIVE_KEYS.has(normalized) || SENSITIVE_KEY.test(key);
}

/** Deep-walk any JSON-ish value, redacting strings and the values of sensitive keys, within a node budget. */
export function scrubValue(value: unknown, budget: { nodes: number } = { nodes: MAX_NODES }, depth = 0): unknown {
  if (budget.nodes <= 0 || depth > MAX_DEPTH) return '[truncated]';
  budget.nodes -= 1;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return scrubText(value);
  if (typeof value !== 'object') return undefined;
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, budget, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === '__proto__') continue;
    out[key] = sensitiveKey(key) ? '<redacted>' : scrubValue(item, budget, depth + 1);
  }
  return out;
}

function normalizeFramePath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  const modules = path.lastIndexOf('/node_modules/');
  if (modules >= 0) return `node_modules/${path.slice(modules + '/node_modules/'.length)}`;
  for (const root of ['/dist/', '/src/', '/test/']) {
    const at = path.lastIndexOf(root);
    if (at >= 0) return `app://${path.slice(at)}`;
  }
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function scrubFrame(frame: StackFrame): StackFrame {
  const { vars: _vars, pre_context: _pre, context_line: _line, post_context: _post, ...rest } = frame;
  return {
    ...rest,
    filename: normalizeFramePath(frame.filename),
    abs_path: normalizeFramePath(frame.abs_path),
  };
}

function allowlistedHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (ALLOWED_HEADERS.has(lower) && typeof value === 'string') out[lower] = scrubText(value);
  }
  return out;
}

function scrubTags(tags: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    const text = String(value);
    out[key] = EXEMPT_TAGS.has(key) ? text : sensitiveKey(key) ? '<redacted>' : scrubText(text);
  }
  return out;
}

/** Sentry `beforeSend`: keep only tee-docker's own captures, rebuilt from an allowlist; fail closed on any error. */
export function scrubEvent(event: ErrorEvent, _hint?: EventHint): ErrorEvent | null {
  try {
    const tags = (event.tags ?? {}) as Record<string, unknown>;
    const capture = tags[CAPTURE_TAG];
    if (typeof capture !== 'string') return null;

    const route = typeof tags.route === 'string' ? tags.route : undefined;
    const method = typeof tags.method === 'string' ? tags.method : undefined;
    if (capture === 'server' && route !== undefined && method !== undefined) {
      event.request = { method, url: route, headers: allowlistedHeaders(event.request?.headers) };
      event.transaction = `${method} ${route}`;
    } else {
      delete event.request;
      delete event.transaction;
    }
    delete event.user;
    delete event.server_name;
    delete event.modules;
    delete event.extra;

    event.tags = scrubTags(tags);
    if (typeof event.message === 'string') event.message = scrubText(event.message);
    for (const exception of event.exception?.values ?? []) {
      if (typeof exception.value === 'string') exception.value = scrubText(exception.value);
      if (typeof exception.type === 'string') exception.type = scrubText(exception.type, { paths: false });
      if (exception.stacktrace?.frames) exception.stacktrace.frames = exception.stacktrace.frames.map(scrubFrame);
    }
    if (event.contexts) event.contexts = scrubValue(event.contexts) as ErrorEvent['contexts'];
    if (event.fingerprint) event.fingerprint = event.fingerprint.map((part) => scrubText(part));
    if (event.breadcrumbs) {
      event.breadcrumbs = event.breadcrumbs
        .map((crumb) => scrubBreadcrumb(crumb))
        .filter((crumb): crumb is Breadcrumb => crumb !== null);
    }
    return event;
  } catch {
    return null;
  }
}

/** Sentry `beforeBreadcrumb`: console output is never sent, outgoing request URLs keep only their origin. */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  try {
    if (breadcrumb.category === 'console') return null;
    if (breadcrumb.category === 'http' || breadcrumb.category === 'fetch') {
      const data = breadcrumb.data ?? {};
      let origin: string | undefined;
      try {
        origin = typeof data.url === 'string' ? new URL(data.url).origin : undefined;
      } catch {
        origin = undefined;
      }
      return {
        ...breadcrumb,
        message: undefined,
        data: {
          ...(origin !== undefined ? { url: origin } : {}),
          ...(typeof data.method === 'string' ? { method: data.method } : {}),
          ...(typeof data.status_code === 'number' ? { status_code: data.status_code } : {}),
        },
      };
    }
    return {
      ...breadcrumb,
      ...(typeof breadcrumb.message === 'string' ? { message: scrubText(breadcrumb.message) } : {}),
      ...(breadcrumb.data ? { data: scrubValue(breadcrumb.data) as Breadcrumb['data'] } : {}),
    };
  } catch {
    return null;
  }
}
