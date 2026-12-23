import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { startBot, type TestBot } from './bot.js';

describe('the database under load', () => {
  let bot: TestBot;
  beforeEach(async () => {
    bot = await startBot();
  });
  afterEach(() => bot.stop());

  it('saves everything when a whole server writes at once', async () => {
    const server = bot.server('Alpha');
    const members = Array.from({ length: 20 }, (_, i) => server.member(`m${i}`));
    const replies = await Promise.all(members.map((m) => bot.command(m, 'remind set', { when: '1h', about: 'standup' })));
    expect(replies.filter((r) => !r.text.includes('Got it'))).toEqual([]);
  }, 30_000);

  // Prisma sizes its pool by CPU count, so on a small machine the test above can pass by luck. This one can't.
  it('waits its turn, even behind something slow', async () => {
    const order: string[] = [];
    let started = (): void => {};
    const running = new Promise<void>((resolve) => (started = resolve));
    const slow = prisma.$transaction(async (tx) => {
      await tx.job.count();
      started();
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      order.push('slow transaction');
    });
    await running;
    await Promise.all([
      slow,
      prisma.job.count().then(() => order.push('query')),
      prisma.$transaction((tx) => tx.job.count()).then(() => order.push('transaction')),
    ]);
    expect(order[0]).toBe('slow transaction');
    expect(order).toHaveLength(3);
  }, 30_000);
});
