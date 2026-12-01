// Request-body arrays that refuse an over-long array before validating a single element, so a large body cannot buy CPU.
import { z } from 'zod';

/** Same result and error shape as z.array(item).min(min).max(max), but the length is checked before any element is visited. */
export function boundedArray<T extends z.ZodType>(item: T, max: number, min = 0) {
  return z.preprocess((value, ctx) => {
    if (Array.isArray(value) && value.length > max) {
      ctx.addIssue({ code: 'too_big', origin: 'array', maximum: max, inclusive: true, input: value });
    }
    return value;
  }, z.array(item).min(min).max(max));
}
