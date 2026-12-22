import pino from 'pino';
import type { DestinationStream } from 'pino';
import { logFields } from './boundary.ts';
import type { Logger, LogLevel } from './boundary.ts';

// One JSON object per line. Fields pass through the allowlist in boundary.ts,
// so callers cannot add phone numbers, chat IDs, message text or credentials.
export function makeLogger(level: LogLevel | 'silent', destination: DestinationStream = pino.destination(1)): Logger {
  const output = pino({
    level, base: undefined, timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: label => ({ level: label }) },
  }, destination);
  return (message, { level: severity = 'warn', ...fields } = {}) => {
    output[severity](logFields.safeParse(fields).data ?? {}, message);
  };
}
