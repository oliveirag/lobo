import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db.js';
import progress from '../src/modules/team/commands/progress.js';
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
  await prisma.feedEvent.createMany({
    data: titles.map((title) => ({ guildId: server.id, deliveryId: `github:${title}#0`, source: 'github', kind: 'pr.merged', key: 'o/r', title })),
  });
  const events = await prisma.feedEvent.findMany({ where: { guildId: server.id }, orderBy: { id: 'asc' } });
  const payload = (feedEventId: number) => JSON.stringify({ feedEventId, channelId: server.channel('dev').id, detailIsSafe: true });
  await prisma.job.createMany({
    data: events.map(({ id }, i) => ({ type: 'dev.notify', guildId: server.id, runAt: new Date(from + i), payload: payload(id) })),
  });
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
    await bot.runDueJobs(new Date(), { realBatch: true });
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

describe('cleaning up', () => {
  const NOON = new Date('2030-06-15T12:00:00Z');
  const DAY = 86_400_000;
  const ago = (ms: number) => new Date(NOON.getTime() - ms);
  const jobs = async () => (await prisma.job.findMany({ orderBy: { id: 'asc' } })).map((j) => j.payload);
  const oldJob = (status: string, runAt: Date, name: string, guildId: string | null = a.id) =>
    prisma.job.create({ data: { type: 'dev.notify', status, runAt, guildId, payload: name, createdAt: ago(400 * DAY) } });

  beforeEach(() => vi.setSystemTime(NOON));

  it('deletes events older than 120 days, in every server lobo is in, and nothing newer', async () => {
    for (const server of [a, b]) {
      await past(server, 'too old', 3, ago(120 * DAY + 1));
      await past(server, 'just in time', 3, ago(120 * DAY));
    }
    await bot.hourlyCheck();
    expect(await stored()).toEqual(Array.from({ length: 6 }, () => 'just in time'));
  });

  it('leaves /progress the same for the longest period it can show', async () => {
    const { max_value: days } = progress.data.toJSON().options!.find((o) => o.name === 'days') as { max_value: number };
    await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    await bot.command(a.member('ana'), 'team link', { github: 'ana' });
    await past(a, 'too old', 5, ago(days * DAY + 1));
    await past(a, 'first moment', 3, ago(days * DAY));
    await past(a, 'new', 4, ago(DAY));
    // Someone else each time, because the command makes people wait.
    const show = async (name: string) => (await bot.command(a.member(name), 'progress', { days })).text;
    const before = await show('bo');
    expect(before).toContain('7 merged');
    await bot.hourlyCheck();
    expect(await prisma.feedEvent.count()).toBe(7);
    expect(await show('cy')).toBe(before);
  });

  it('deletes jobs that finished over 7 days ago, but never one that is pending or running', async () => {
    for (const status of ['done', 'failed', 'pending', 'running']) {
      await oldJob(status, ago(7 * DAY + 1), `old ${status}`);
      await oldJob(status, ago(7 * DAY), `new ${status}`);
    }
    await oldJob('done', ago(8 * DAY), 'old without a server', null);
    await bot.hourlyCheck();
    expect(await jobs()).toEqual(['new done', 'new failed', 'old pending', 'new pending', 'old running', 'new running']);
  });

  it('also cleans up when lobo starts', async () => {
    await past(a, 'too old', 3, ago(121 * DAY));
    await oldJob('done', ago(8 * DAY), 'old');
    bot = await bot.restart();
    expect([await stored(), await jobs()]).toEqual([[], []]);
  });

  it('keeps the events and waiting jobs of a server that removed lobo, for when it adds him back', async () => {
    await bot.connected();
    await past(a, 'too old', 3, ago(121 * DAY));
    await prisma.job.create({ data: { type: 'mod.unban', guildId: a.id, runAt: ago(8 * DAY), payload: 'null' } });
    await prisma.job.create({ data: { type: 'missed:mod.unban', guildId: a.id, runAt: ago(8 * DAY), payload: 'null' } });
    await bot.removedFrom(a);
    await bot.hourlyCheck();
    expect(await stored()).toHaveLength(3);
    expect(await prisma.job.count({ where: { guildId: a.id, status: 'pending' } })).toBe(2);
  });

  it('answers commands and webhooks while it deletes 100,000 rows', async () => {
    const [cutEvents, cutJobs] = [ago(121 * DAY).getTime(), ago(8 * DAY).getTime()];
    const hook = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const numbers = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50000)';
    await prisma.$executeRawUnsafe(`INSERT INTO "FeedEvent" ("guildId", "deliveryId", "source", "kind", "key", "title", "createdAt")
      ${numbers} SELECT '${b.id}', 'github:' || i, 'github', 'pr.merged', 'o/r', 'Old', ${cutEvents} FROM n`);
    await prisma.$executeRawUnsafe(`INSERT INTO "Job" ("type", "guildId", "payload", "runAt", "status", "createdAt")
      ${numbers} SELECT 'dev.notify', '${b.id}', 'null', ${cutJobs}, 'done', ${cutJobs} FROM n`);
    const oldEvents = () => prisma.feedEvent.count({ where: { title: 'Old' } });
    const finishedJobs = () => prisma.job.count({ where: { status: 'done' } });
    expect([await oldEvents(), await finishedJobs()]).toEqual([50_000, 50_000]);

    const cleaning = bot.hourlyCheck();
    for (const left of [oldEvents, finishedJobs]) {
      await vi.waitUntil(async () => (await left()) < 50_000, 30_000);
      expect((await bot.github(hook, 'pull_request', mergedPr(`During ${left.name}`))).statusCode).toBe(202);
      expect((await bot.command(manager(a), 'config dev list')).text).toContain('o/r');
      // Another check that starts meanwhile doesn't clean up a second time.
      await bot.hourlyCheck();
      expect(await left()).toBeGreaterThan(0);
    }

    await cleaning;
    expect([await oldEvents(), await finishedJobs()]).toEqual([0, 0]);
    expect(await stored()).toHaveLength(2);
  }, 60_000);
});
