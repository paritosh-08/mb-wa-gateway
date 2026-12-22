import { z } from 'zod';

export const logLevel = z.enum(['debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof logLevel>;

// The only fields a log line may carry. Labels are fixed category names: the
// pattern has no digits or '@', so a phone number or chat ID cannot pass.
const label = z.string().regex(/^[A-Za-z][A-Za-z_-]{0,63}$/).optional().catch(undefined);
const count = z.number().optional().catch(undefined);
export const logFields = z.object({
  operation: label, reason: label, mode: label, source: label, kind: label, signal: label,
  status: count, durationMs: count, rows: count, skipped: count, bytes: count, attempt: count, delayMs: count,
  port: count, hosted: z.boolean().optional().catch(undefined), relay: z.boolean().optional().catch(undefined),
});
export type LogFields = z.infer<typeof logFields>;
// Messages are fixed text or safe categories. Failures default to `warn`.
export type Logger = (message: string, fields?: LogFields & { level?: LogLevel }) => void;

// Protobuf 64-bit fields may be numbers or Long-like values. Keep conversion
// here so untrusted timestamp and length fields never reach the recorder.
export const wireNumber = z.unknown().transform((value, ctx) => {
  if (typeof value !== 'number' && typeof value !== 'string' &&
      (typeof value !== 'object' || value === null)) {
    ctx.issues.push({ code: 'custom', input: value, message: 'Expected numeric value' });
    return z.NEVER;
  }
  try {
    const number = Number(value.toString());
    if (Number.isFinite(number)) return number;
  } catch {
    // A malformed conversion is invalid input, not a recorder failure.
  }
  ctx.issues.push({ code: 'custom', input: value, message: 'Expected finite numeric value' });
  return z.NEVER;
});

export const errorMetadata = z.object({
  name: z.string().optional(),
  code: z.string().optional(),
  status: z.number().optional(),
  output: z.object({ statusCode: z.number().optional() }).optional(),
});
