import { performance } from 'node:perf_hooks';
import {
  assertTypedDataBounds,
  MAX_TYPED_DATA_WORK,
  splitArrayType,
  type TypedDataInput,
} from '../src/session/typed-data-bounds';
import { REAL_WORLD_PAYLOADS, seaportBulk } from './fixtures/eip712-payloads';

/**
 * Bounds on EIP-712 typed data. Core hashes the payload synchronously and has
 * no size limit, so a 100 KB body could stall the event loop for over half a
 * second. These pin both directions: genuine traffic always passes, and every
 * cost axis (types, fields, depth, nodes, struct instances x closure) is
 * refused at a fixed edge.
 */
describe('typed-data bounds', () => {
  const td = (over: Partial<TypedDataInput> & Pick<TypedDataInput, 'types' | 'message'>): TypedDataInput => ({
    domain: {},
    primaryType: 'Root',
    ...over,
  });
  const refusal = (input: TypedDataInput): string => {
    try {
      assertTypedDataBounds(input);
    } catch (error) {
      expect((error as { code?: string }).code).toBe('TEE_INVALID_BODY');
      return (error as Error).message;
    }
    throw new Error('expected a refusal');
  };
  const flat = (n: number) =>
    td({ types: { Root: [{ name: 'xs', type: 'uint8[]' }] }, message: { xs: Array(n).fill(1) } });

  describe('real-world payloads pass', () => {
    it.each(Object.entries(REAL_WORLD_PAYLOADS))('%s', (_name, fixture) => {
      expect(() => assertTypedDataBounds(fixture.typedData)).not.toThrow();
    });

    it('the largest Seaport bulk listing that fits the 100 KB body limit', () => {
      const { typedData } = seaportBulk(7, 58);
      expect(JSON.stringify({ address: '0x' + 'c'.repeat(40), typedData }).length).toBeLessThan(100 * 1024);
      expect(() => assertTypedDataBounds(typedData)).not.toThrow();
    });
  });

  describe('type table', () => {
    const struct = (n: number, prefix = 'f') => Array.from({ length: n }, (_, i) => ({ name: `${prefix}${i}`, type: 'uint8' }));
    const manyTypes = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i === 0 ? 'Root' : `SECRET-${i}`, struct(1)]));

    it('accepts 64 types and refuses 65', () => {
      expect(() => assertTypedDataBounds(td({ types: manyTypes(64), message: {} }))).not.toThrow();
      expect(refusal(td({ types: manyTypes(65), message: {} }))).toBe('typedData declares more than 64 types');
    });

    it('accepts a 64-field struct and refuses 65', () => {
      expect(() => assertTypedDataBounds(td({ types: { Root: struct(64) }, message: {} }))).not.toThrow();
      expect(refusal(td({ types: { Root: [], 'SECRET-wide': struct(65) }, message: {} }))).toBe(
        'typedData declares a struct with more than 64 fields',
      );
    });

    it('accepts 32 array dimensions and refuses 33', () => {
      const dims = (n: number) => td({ types: { Root: [{ name: 'x', type: 'uint8' + '[]'.repeat(n) }] }, message: {} });
      expect(() => assertTypedDataBounds(dims(32))).not.toThrow();
      expect(refusal(dims(33))).toBe('typedData nests more than 32 levels deep');
    });

    it('never echoes a caller-chosen type name', () => {
      expect(refusal(td({ types: manyTypes(65), message: {} }))).not.toContain('SECRET');
      expect(refusal(td({ types: { Root: [], 'SECRET-wide': struct(65) }, message: {} }))).not.toContain('SECRET');
    });

    it('lets a type cycle through for core to refuse', () => {
      const types = { Root: [{ name: 'b', type: 'B' }], B: [{ name: 'r', type: 'Root[]' }] };
      expect(() => assertTypedDataBounds(td({ types, message: { b: { r: [] } } }))).not.toThrow();
    });
  });

  describe('message and domain', () => {
    const nested = (levels: number): Record<string, unknown> => {
      let value: Record<string, unknown> = {};
      for (let i = 0; i < levels; i++) value = { n: value };
      return value;
    };

    it('accepts 32 levels of nesting below the message and refuses 33', () => {
      const types = { Root: [{ name: 'n', type: 'Root' }] };
      expect(() => assertTypedDataBounds(td({ types, message: nested(32) }))).not.toThrow();
      expect(refusal(td({ types, message: nested(33) }))).toBe('typedData nests more than 32 levels deep');
      expect(refusal(td({ types, message: nested(400) }))).toBe('typedData nests more than 32 levels deep');
    });

    it('refuses one array element past the work budget', () => {
      // nodes = message + domain + the xs key + n elements; one struct field, two objects.
      const edge = MAX_TYPED_DATA_WORK - 3;
      expect(() => assertTypedDataBounds(flat(edge))).not.toThrow();
      expect(refusal(flat(edge + 1))).toBe('typedData is too large to sign');
    });

    it('charges struct instances, not only array elements', () => {
      const empties = (n: number) => td({ types: { Root: [{ name: 'xs', type: 'A[]' }], A: [] }, message: { xs: Array.from({ length: n }, () => ({})) } });
      expect(() => assertTypedDataBounds(empties(4000))).not.toThrow();
      expect(refusal(empties(4400))).toBe('typedData is too large to sign');
    });

    it('charges each struct instance by the size of the type closure it drags in', () => {
      // 32 chained 64-field types make every {w: []} hash a 2050-field closure.
      const wide = (n: number) => {
        const types: Record<string, { name: string; type: string }[]> = { Root: [{ name: 'xs', type: 'A[]' }], A: [{ name: 'w', type: 'W0[]' }] };
        for (let t = 0; t < 32; t++) {
          types[`W${t}`] = Array.from({ length: 64 }, (_, j) => ({ name: `f${j}`, type: j === 0 && t < 31 ? `W${t + 1}[]` : 'uint256' }));
        }
        return td({ types, message: { xs: Array.from({ length: n }, () => ({ w: [] })) } });
      };
      expect(() => assertTypedDataBounds(wide(30))).not.toThrow();
      expect(refusal(wide(40))).toBe('typedData is too large to sign');
    });

    it('walks the domain as well as the message', () => {
      const types = { EIP712Domain: [{ name: 'xs', type: 'uint8[]' }], Root: [] };
      expect(refusal(td({ types, domain: { xs: Array(MAX_TYPED_DATA_WORK).fill(1) }, message: {} }))).toBe(
        'typedData is too large to sign',
      );
    });

    it('charges domain structs by the domain type closure', () => {
      const types: Record<string, { name: string; type: string }[]> = { EIP712Domain: [{ name: 'xs', type: 'A[]' }], A: [{ name: 'w', type: 'W0[]' }], Root: [] };
      for (let t = 0; t < 32; t++) {
        types[`W${t}`] = Array.from({ length: 64 }, (_, j) => ({ name: `f${j}`, type: j === 0 && t < 31 ? `W${t + 1}[]` : 'uint256' }));
      }
      const domain = { xs: Array.from({ length: 40 }, () => ({ w: [] })) };
      expect(refusal(td({ types, domain, message: {} }))).toBe('typedData is too large to sign');
    });

    it.each([['an array', []], ['a number', 42], ['a boolean', true], ['null', null]])('tolerates %s as the domain', (_name, domain) => {
      expect(() => assertTypedDataBounds(td({ types: { Root: [] }, domain, message: {} }))).not.toThrow();
    });
  });

  // JSON.parse makes "__proto__" an own key; the validated copy silently drops
  // it, but core is handed the caller's object, so the bounds must see it.
  describe('keys the validated copy drops', () => {
    it('counts a struct declared under __proto__', () => {
      const fieldsJson = JSON.stringify(Array.from({ length: 65 }, (_, i) => ({ name: `f${i}`, type: 'uint8' })));
      const input = JSON.parse(`{"domain":{},"types":{"Root":[],"__proto__":${fieldsJson}},"primaryType":"Root","message":{}}`);
      expect(refusal(input)).toBe('typedData declares a struct with more than 64 fields');
    });

    it('walks a message value stored under __proto__', () => {
      const input = JSON.parse(`{"domain":{},"types":{"Root":[]},"primaryType":"Root","message":{"__proto__":[${Array(MAX_TYPED_DATA_WORK).fill(1).join(',')}]}}`);
      expect(refusal(input)).toBe('typedData is too large to sign');
    });

    it.each([['a number', '5'], ['an array of non-objects', '[1,2]'], ['a field with no type', '[{"name":"x"}]']])(
      'tolerates %s under __proto__',
      (_name, value) => {
        const input = JSON.parse(`{"domain":{},"types":{"Root":[],"__proto__":${value}},"primaryType":"Root","message":{}}`);
        expect(() => assertTypedDataBounds(input)).not.toThrow();
      },
    );
  });

  describe('splitArrayType', () => {
    it.each([
      ['uint256', 'uint256', 0],
      ['address[]', 'address', 1],
      ['OrderComponents[2][2][2]', 'OrderComponents', 3],
      ['HyperliquidTransaction:SendAsset', 'HyperliquidTransaction:SendAsset', 0],
      ['uint8[', 'uint8[', 0],
    ])('%s', (type, base, dimensions) => {
      expect(splitArrayType(type)).toEqual({ base, dimensions });
    });

    it('stops scanning past the depth limit', () => {
      expect(splitArrayType('T' + '[]'.repeat(45_000)).dimensions).toBe(33);
    });
  });

  // A regex loop over array suffixes took seconds on a long type string; the
  // check itself must never become the stall it exists to prevent.
  describe('cost of the check', () => {
    const fastest = (fn: () => void): number => {
      let best = Infinity;
      for (let i = 0; i < 5; i++) {
        const started = performance.now();
        fn();
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };

    it('refuses a 45,000-dimension type string quickly', () => {
      const input = td({ types: { Root: [{ name: 'x', type: 'T' + '[]'.repeat(45_000) }] }, message: {} });
      expect(fastest(() => refusal(input))).toBeLessThan(20);
    });

    it('clears a 100 KB payload quickly', () => {
      const { typedData } = seaportBulk(7, 58);
      expect(fastest(() => assertTypedDataBounds(typedData))).toBeLessThan(20);
    });

    it('refuses a 100 KB flat array quickly', () => {
      const input = flat(50_000);
      expect(fastest(() => refusal(input))).toBeLessThan(20);
    });
  });
});
