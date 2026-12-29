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

/** The titles of the events lobo stored, in that order. */
const stored = async () => (await prisma.feedEvent.findMany({ orderBy: { id: 'asc' } })).map((e) => e.title);

const mergedPr = (title: string) => ({
  action: 'closed',
  repository: { full_name: 'o/r' },
  sender: { login: 'ana' },
  pull_request: { number: 7, title, html_url: 'https://github.com/o/r/pull/7', merged: true, base: { ref: 'main' }, user: { login: 'ana' } },
});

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

describe('deliveries of several servers that wait at the same time', () => {
  it("takes another server's next, however many a server has waiting, and keeps each server's own order", async () => {
    const [hookA, hookB] = [await bot.followRepo(manager(a), 'o/r', a.channel('dev')), await bot.followRepo(manager(b), 'o/r', b.channel('dev'))];
    const names = numbered('Alpha', 40);
    const answers = await Promise.all([
      ...names.map((name) => bot.github(hookA, 'pull_request', mergedPr(name))),
      bot.github(hookB, 'pull_request', mergedPr('Beta 1.')),
    ]);
    expect(new Set(answers.map((res) => res.statusCode))).toEqual(new Set([202]));
    const order = (await stored()).map((title) => /(Alpha|Beta) \d+\./.exec(title)![0]);
    expect(order.filter((name) => name !== 'Beta 1.')).toEqual(names);
    // The first ones of Alpha can be done before Beta's has even arrived.
    expect(order.indexOf('Beta 1.')).toBeLessThan(5);
  });

  it('refuses more once 300 of a server wait, and still takes those of another server', async () => {
    const github = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const jira = await bot.followProject(manager(a), 'APP', a.channel('dev'));
    const other = await bot.followRepo(manager(b), 'o/r', b.channel('dev'));
    const issue = (i: number) => ({
      timestamp: i,
      webhookEvent: 'jira:issue_created',
      user: { accountId: 'ana', displayName: 'Ana' },
      issue: { key: `APP-${i}`, self: 'https://alpha.atlassian.net/rest/api/2/issue/1', fields: { summary: 'Work', project: { key: 'APP' } } },
    });
    const sent = Array.from({ length: 250 }, (_, i) => [
      bot.github(github, 'pull_request', mergedPr(`Alpha ${i}.`)),
      bot.jira(jira, issue(i)),
    ]).flat();
    const fine = await bot.github(other, 'pull_request', mergedPr('Beta 1.'));
    expect(fine.statusCode).toBe(202);
    const codes = (await Promise.all(sent)).map((res) => res.statusCode);
    expect(new Set(codes)).toEqual(new Set([202, 429]));
    const taken = codes.filter((code) => code === 202).length;
    expect(taken).toBeGreaterThanOrEqual(300);
    expect(await prisma.feedEvent.count({ where: { guildId: a.id } })).toBe(taken);
  }, 30_000);
});
