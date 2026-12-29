import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { startBot, type TestBot } from './bot.js';
import type { FakeChannel, FakeServer } from './discord.js';

const manager = (server: FakeServer) => server.member('mia', { permissions: PermissionFlagsBits.ManageGuild });

let bot: TestBot;
let a: FakeServer;
let b: FakeServer;

beforeEach(async () => {
  bot = await startBot();
  a = bot.server('Alpha');
  b = bot.server('Beta');
  for (const server of [a, b]) {
    await bot.turnOn(server, 'dev');
    await bot.turnOn(server, 'team');
  }
});
afterEach(() => bot.stop());

/** Due posts for a server, oldest first, as many deliveries would leave them. */
async function duePosts(server: FakeServer, titles: string[]) {
  const from = Date.now() - 3_600_000;
  for (const [i, title] of titles.entries()) {
    const event = await prisma.feedEvent.create({
      data: { guildId: server.id, deliveryId: `github:${title}#0`, source: 'github', kind: 'pr.merged', key: 'o/r', title },
    });
    const payload = JSON.stringify({ feedEventId: event.id, channelId: server.channel('dev').id, detailIsSafe: true });
    await prisma.job.create({ data: { type: 'dev.notify', guildId: server.id, runAt: new Date(from + i), payload } });
  }
}
const numbered = (name: string, count: number) => Array.from({ length: count }, (_, i) => `${name} ${i + 1}.`);
const titles = (channel: FakeChannel) => channel.sent.map((m) => /(Alpha|Beta) \d+\./.exec(m.text)?.[0]);

describe('due jobs of several servers', () => {
  it("runs another server's job in the first run, however many a server has waiting", async () => {
    await duePosts(a, numbered('Alpha', 1000));
    await duePosts(b, ['Beta 1.']);
    await bot.runDueJobs(new Date(), { batchSize: undefined });
    expect(titles(b.channel('dev'))).toEqual(['Beta 1.']);
    expect(titles(a.channel('dev'))).toEqual(numbered('Alpha', 50));
  });

  it("doesn't wait for a server whose posts are slow, and keeps each server's own order", async () => {
    await duePosts(a, numbered('Alpha', 3));
    await duePosts(b, numbered('Beta', 3));
    const [slow, other] = [a.channel('dev'), b.channel('dev')];
    // Alpha's first post only gets through once all of Beta's have.
    let betaIsDone = () => {};
    const done = new Promise<void>((resolve) => (betaIsDone = resolve));
    const sendSlow = slow.send.bind(slow);
    slow.send = async (payload) => {
      await done;
      return sendSlow(payload);
    };
    const send = other.send.bind(other);
    other.send = async (payload) => {
      const message = await send(payload);
      if (other.sent.length === 3) betaIsDone();
      return message;
    };
    await bot.runDueJobs();
    expect(titles(slow)).toEqual(numbered('Alpha', 3));
    expect(titles(other)).toEqual(numbered('Beta', 3));
  });
});
