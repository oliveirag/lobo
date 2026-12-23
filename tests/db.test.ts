import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
});
