import { z } from 'zod';
import { boundedArray } from '../src/common/bounded-array';
import { invalidBodyMessage } from '../src/common/invalid-body';

describe('boundedArray', () => {
  it('refuses an over-long array with one too_big issue and never visits an element', () => {
    let visited = 0;
    const schema = z.object({ scopes: boundedArray(z.string().refine(() => { visited += 1; return true; }), 4, 1) });
    const result = schema.safeParse({ scopes: Array(50_000).fill(1) });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toHaveLength(1);
    expect(result.error?.issues[0]).toMatchObject({ code: 'too_big', path: ['scopes'], maximum: 4 });
    expect(visited).toBe(0);
  });

  it('accepts exactly the maximum and refuses one more', () => {
    const schema = boundedArray(z.string(), 3);
    expect(schema.safeParse(['a', 'b', 'c']).success).toBe(true);
    expect(schema.safeParse(['a', 'b', 'c', 'd']).success).toBe(false);
  });

  it('keeps the minimum, element and type checks of a plain array schema', () => {
    const schema = boundedArray(z.string(), 4, 1);
    expect(schema.safeParse([]).success).toBe(false);
    expect(schema.safeParse([1]).success).toBe(false);
    expect(schema.safeParse('not-an-array').success).toBe(false);
    expect(schema.safeParse({ length: 2 }).success).toBe(false);
  });

  it('stays optional when wrapped', () => {
    const schema = z.object({ tags: boundedArray(z.string(), 32).optional() }).strict();
    expect(schema.safeParse({}).success).toBe(true);
  });

  it('renders the same caller-facing message as the plain array schema it replaces', () => {
    const before = z.object({ tags: z.array(z.string()).max(32) }).strict();
    const after = z.object({ tags: boundedArray(z.string(), 32) }).strict();
    for (const body of [{ tags: Array(33).fill('x') }, { tags: Array(50_000).fill(1) }, { tags: 'x' }, {}, { tags: ['x'], extra: 1 }]) {
      const old = before.safeParse(body);
      const now = after.safeParse(body);
      expect(now.success).toBe(old.success);
      if (!old.success && !now.success) {
        expect(invalidBodyMessage('body must be { tags }', now.error, body)).toBe(invalidBodyMessage('body must be { tags }', old.error, body));
      }
    }
  });
});
