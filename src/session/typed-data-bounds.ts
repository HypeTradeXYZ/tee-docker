// DoS bounds on EIP-712 typed data: core hashes it synchronously with no size limit, so the endpoint caps the work first.
import { TeeError } from '../common/tee-error';

export const MAX_TYPED_DATA_TYPES = 64;
export const MAX_TYPED_DATA_FIELDS = 64;
export const MAX_TYPED_DATA_DEPTH = 32;
export const MAX_TYPED_DATA_WORK = 4608;
const STRUCT_WORK_DIVISOR = 16;
const DOMAIN_TYPE = 'EIP712Domain';
const TOO_DEEP = `typedData nests more than ${MAX_TYPED_DATA_DEPTH} levels deep`;
const TOO_LARGE = 'typedData is too large to sign';

/** The caller's own typed data after the envelope check; read defensively, because the parsed copy drops keys core still sees. */
export interface TypedDataInput {
  readonly types: object;
  readonly primaryType: string;
  readonly domain: unknown;
  readonly message: unknown;
}

/** Split `T[2][]` into `T` and its array depth with one backwards scan that stops past the limit; a regex loop would be quadratic. */
export function splitArrayType(type: string): { base: string; dimensions: number } {
  let end = type.length;
  let dimensions = 0;
  while (end > 0 && type[end - 1] === ']' && dimensions <= MAX_TYPED_DATA_DEPTH) {
    const open = type.lastIndexOf('[', end - 1);
    if (open < 0) break;
    end = open;
    dimensions += 1;
  }
  return { base: type.slice(0, end), dimensions };
}

function refuse(message: string): TeeError {
  return new TeeError('TEE_INVALID_BODY', message);
}

function declares(types: object, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(types, name);
}

function fieldsOf(types: object, name: string): readonly unknown[] {
  const fields: unknown = declares(types, name) ? (types as Record<string, unknown>)[name] : undefined;
  return Array.isArray(fields) ? fields : [];
}

function fieldType(field: unknown): string {
  if (field === null || typeof field !== 'object') return '';
  const type: unknown = (field as { type?: unknown }).type;
  return typeof type === 'string' ? type : '';
}

function reachableFieldCount(types: object, roots: readonly string[]): number {
  const seen = new Set<string>();
  const pending: string[] = [];
  for (const root of roots) {
    if (declares(types, root) && !seen.has(root)) {
      seen.add(root);
      pending.push(root);
    }
  }
  let fields = 0;
  while (pending.length > 0) {
    for (const field of fieldsOf(types, pending.pop() as string)) {
      fields += 1;
      const { base } = splitArrayType(fieldType(field));
      if (declares(types, base) && !seen.has(base)) {
        seen.add(base);
        pending.push(base);
      }
    }
  }
  return fields;
}

/** Refuse typed data whose hashing would stall the process, in one bounded iterative pass; messages never echo caller-chosen names. */
export function assertTypedDataBounds(typedData: TypedDataInput): void {
  const { types } = typedData;
  const names = Object.keys(types);
  if (names.length > MAX_TYPED_DATA_TYPES) {
    throw refuse(`typedData declares more than ${MAX_TYPED_DATA_TYPES} types`);
  }
  for (const name of names) {
    const fields = fieldsOf(types, name);
    if (fields.length > MAX_TYPED_DATA_FIELDS) {
      throw refuse(`typedData declares a struct with more than ${MAX_TYPED_DATA_FIELDS} fields`);
    }
    for (const field of fields) {
      if (splitArrayType(fieldType(field)).dimensions > MAX_TYPED_DATA_DEPTH) throw refuse(TOO_DEEP);
    }
  }

  const structFields = reachableFieldCount(types, [typedData.primaryType, DOMAIN_TYPE]);
  let nodes = 2;
  let objects = 0;
  const stack: unknown[] = [typedData.message, typedData.domain];
  const depths: number[] = [0, 0];
  while (stack.length > 0) {
    const value = stack.pop();
    const depth = depths.pop() as number;
    if (value === null || typeof value !== 'object') continue;
    if (depth > MAX_TYPED_DATA_DEPTH) throw refuse(TOO_DEEP);
    const children: readonly unknown[] = Array.isArray(value) ? value : Object.values(value);
    if (!Array.isArray(value)) objects += 1;
    nodes += children.length;
    if (nodes + Math.floor((objects * structFields) / STRUCT_WORK_DIVISOR) > MAX_TYPED_DATA_WORK) throw refuse(TOO_LARGE);
    for (const child of children) {
      stack.push(child);
      depths.push(depth + 1);
    }
  }
}
