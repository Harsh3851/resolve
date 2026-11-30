import { pino, type DestinationStream, type Logger, type LevelWithSilent } from 'pino';

/**
 * Paths censored in every log line. Covers headers carrying credentials and common secret
 * field names at the top level and one level deep (pino wildcards match one segment).
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["x-resolve-signature"]',
  'req.headers["x-resolve-proxy-secret"]',
  'req.headers["x-resolve-operator-token"]',
  'res.headers["set-cookie"]',
  ...[
    'password',
    'token',
    'accessToken',
    'refreshToken',
    'secret',
    'apiKey',
    'authorization',
  ].flatMap((k) => [k, `*.${k}`]),
];

export function createLogger(
  level: LevelWithSilent,
  base: Record<string, unknown> = {},
  destination?: DestinationStream,
): Logger {
  const options = {
    level,
    base: { service: 'resolve-api', ...base },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    formatters: { level: (label: string) => ({ level: label }) },
  };
  return destination ? pino(options, destination) : pino(options);
}
