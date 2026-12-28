const stamp = (): string => new Date().toISOString();

export interface Logger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/**
 * Discord's errors carry what lobo tried to send, which can quote someone's message, and an address that can hold a token.
 * Neither belongs in the host's logs.
 */
function printable(arg: unknown): unknown {
  if (!(arg instanceof Error)) return arg;
  const cause = printable(arg.cause);
  if (!('requestBody' in arg) && cause === arg.cause) return arg;
  const { status, method } = arg as { status?: unknown; method?: unknown };
  const facts = 'requestBody' in arg ? ` (${String(method)}, status ${String(status)})` : '';
  const why = cause === undefined ? [] : ['\ncaused by', cause].map(String);
  return [`${arg.stack}${facts}`, ...why].join(' ');
}

const print = (args: unknown[]): unknown[] => args.map(printable);

export const log: Logger = {
  info: (...args) => console.log(stamp(), 'INFO', ...print(args)),
  warn: (...args) => console.warn(stamp(), 'WARN', ...print(args)),
  error: (...args) => console.error(stamp(), 'ERROR', ...print(args)),
};
