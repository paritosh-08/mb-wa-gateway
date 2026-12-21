import { z } from 'zod';

export type Logger = (message: string) => void;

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
