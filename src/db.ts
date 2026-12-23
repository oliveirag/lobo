import { PrismaClient } from '@prisma/client';

/**
 * SQLite has one writer. Prisma opens a connection per CPU core and more, and under load they fight over
 * that writer until some give up after 5 seconds (P1008). One connection makes queries wait in line instead.
 */
function oneConnection(url: string | undefined): string | undefined {
  if (!url || /[?&]connection_limit=/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}connection_limit=1`;
}

export const prisma = new PrismaClient({
  datasourceUrl: oneConnection(process.env.DATABASE_URL),
  // Transactions leave the line after 2 seconds by default, too soon now that every query waits in it.
  transactionOptions: { maxWait: 10_000 },
});
