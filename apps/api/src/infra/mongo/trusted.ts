import mongoose from 'mongoose';

/**
 * Marks a server-built filter operator object (`{ $in: [...] }`, `{ $lte: date }`) as trusted.
 * `sanitizeFilter` is on globally (ADR-0004), so any `$`-object in a filter value is otherwise
 * wrapped in `$eq` and silently matches nothing. Only ever wrap values the server constructed
 * from validated input, never a raw request value.
 */
export function op<T extends object>(value: T): T {
  return mongoose.trusted(value);
}
