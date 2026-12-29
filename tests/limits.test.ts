import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
afterEach(async () => {
  vi.useRealTimers();
  await bot.stop();
});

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

/** One Jira update that changes the status `count` times. */
const jiraUpdate = (id: number, count: number) => ({
  timestamp: id,
  webhookEvent: 'jira:issue_updated',
  user: { accountId: 'ana', displayName: 'Ana' },
  issue: { key: `APP-${id}`, self: 'https://alpha.atlassian.net/rest/api/2/issue/1', fields: { summary: 'Work', project: { key: 'APP' } } },
  changelog: { items: Array.from({ length: count }, (_, i) => ({ field: 'status', fromString: `Step ${i}`, toString: `Step ${i + 1}` })) },
});

/** Events a server got at `at`, straight into the database. */
const past = (server: FakeServer, name: string, count: number, at: Date) =>
  prisma.feedEvent.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      guildId: server.id, deliveryId: `github:${name}-${i}#0`, source: 'github', kind: 'pr.merged', key: 'o/r', actor: 'ana', title: name, createdAt: at,
    })),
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

describe('the most changes a server can store in a day', () => {
  const NOON = new Date('2030-01-07T12:00:00Z');
  const count = (server: FakeServer) => prisma.feedEvent.count({ where: { guildId: server.id } });
  const limitLogs = () => bot.logs.filter((args) => String(args[0]).includes('2000'));

  beforeEach(() => vi.setSystemTime(NOON));

  it('counts every change of an update, keeps the ones that still fit, and drops the rest without posting them', async () => {
    const github = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const jira = await bot.followProject(manager(a), 'APP', a.channel('dev'));
    const other = await bot.followProject(manager(b), 'APP', b.channel('dev'));
    await past(a, 'yesterday', 500, new Date('2030-01-06T23:59:59.999Z'));
    await past(a, 'today', 1985, new Date('2030-01-07T00:00:00Z'));

    expect((await bot.jira(jira, jiraUpdate(1, 10))).json()).toEqual({ duplicate: false, stored: 10, queued: 10 });
    expect(limitLogs()).toEqual([]);
    const partly = await bot.jira(jira, jiraUpdate(2, 10));
    expect([partly.statusCode, partly.json()]).toEqual([202, { duplicate: false, stored: 5, queued: 5, dropped: 5 }]);
    const none = await bot.github(github, 'pull_request', mergedPr('Too late'));
    expect([none.statusCode, none.json()]).toEqual([202, { duplicate: false, stored: 0, queued: 0, dropped: 1 }]);
    expect((await bot.jira(jira, jiraUpdate(2, 10))).json()).toMatchObject({ duplicate: true });
    expect(await count(a)).toBe(2500);

    expect((await bot.jira(other, jiraUpdate(3, 10))).json()).toMatchObject({ stored: 10 });
    await bot.runDueJobs();
    const posts = a.channel('dev').sent.map((m) => m.text);
    expect(posts).toHaveLength(15);
    expect(posts.at(-1)).toContain('Step 4 → Step 5');
    expect(b.channel('dev').sent).toHaveLength(10);
  });

  it('logs it once a day, also when lobo restarts in between', async () => {
    const hook = await bot.followProject(manager(a), 'APP', a.channel('dev'));
    await past(a, 'today', 1999, NOON);
    for (let i = 1; i <= 3; i++) await bot.jira(hook, jiraUpdate(i, 10));
    expect(limitLogs()).toEqual([[expect.stringContaining(a.id)]]);

    bot = await bot.restart();
    await bot.jira(hook, jiraUpdate(4, 10));
    expect(limitLogs()).toEqual([]);

    vi.setSystemTime(new Date('2030-01-08T00:00:00Z'));
    expect((await bot.jira(hook, jiraUpdate(5, 10))).json()).toEqual({ duplicate: false, stored: 10, queued: 10 });
    await past(a, 'next day', 1989, new Date());
    await bot.jira(hook, jiraUpdate(6, 1));
    await bot.jira(hook, jiraUpdate(7, 1));
    expect(limitLogs()).toHaveLength(1);
  });

  it("doesn't count what a server doesn't follow", async () => {
    const hook = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    await past(a, 'today', 1999, NOON);
    const elsewhere = { ...mergedPr('Elsewhere'), repository: { full_name: 'o/other' } };
    expect((await bot.github(hook, 'pull_request', elsewhere)).json()).toEqual({ duplicate: false, stored: 0, queued: 0 });
    expect((await bot.github(hook, 'pull_request', mergedPr('Fits'))).json()).toMatchObject({ stored: 1 });
  });
});
