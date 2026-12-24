import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { log } from '../src/core/log.js';
import { prisma } from '../src/db.js';
import { startBot, type TestBot } from './bot.js';
import type { FakeServer } from './discord.js';

// The whole bot, with two servers at once. Each test acts in one server and checks what the other sees.
describe('two servers sharing one bot', () => {
  let bot: TestBot;
  let a: FakeServer;
  let b: FakeServer;

  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    b = bot.server('Beta');
  });
  afterEach(() => bot.stop());

  const manager = (server: FakeServer) => server.member('mia', { permissions: PermissionFlagsBits.ManageGuild });

  it('keeps a command’s settings in the server that ran it', async () => {
    await bot.command(manager(a), 'config modules disable', { module: 'fun' });

    const inA = await bot.command(a.member('ana'), 'coinflip');
    const inB = await bot.command(b.member('ben'), 'coinflip');
    expect(inA.text).toMatch(/off in this server/);
    expect(inA.ephemeral).toBe(true);
    expect(inB.text).toMatch(/heads|tails/i);
  });

  it('refuses a command the member has no permission for', async () => {
    const reply = await bot.command(a.member('ana'), 'config view');
    expect(reply.text).toMatch(/don't have permission/);
  });

  it('answers a button only in the server that posted it', async () => {
    const [general, blue] = [a.channel('general'), a.role('Blue')];
    const mod = a.member('mia', { permissions: PermissionFlagsBits.ManageRoles, rank: 50 });
    await bot.command(mod, 'rolepanel create', { title: 'Colors' }, general);
    const panel = general.sent.at(-1)!;
    await bot.command(mod, 'rolepanel add', { panel: panelNumber(panel.text), role: blue }, general);

    const [ana, ben] = [a.member('ana'), b.member('ben')];
    const button = panel.buttons[0]!;
    expect((await bot.click(ben, button)).text).toMatch(/isn't on this panel/);
    expect((await bot.click(ana, button)).text).toContain('Gave you');
    expect(ana.roleNames).toEqual(['Blue']);
    expect(ben.roleNames).toEqual([]);
  });

  it('posts a feed only in the server that connected it', async () => {
    for (const server of [a, b]) await turnOn(bot, server, 'dev');
    const [dev, other] = [a.channel('dev'), b.channel('dev')];
    await bot.command(manager(a), 'config dev add', { source: 'github', target: 'o/r', channel: dev });

    const res = await bot.github('pull_request', mergedPr);
    expect(res.statusCode).toBe(202);
    expect(dev.sent).toEqual([]);

    await bot.runDueJobs();
    expect(dev.sent.map((m) => m.text)).toEqual([expect.stringContaining('Ship it')]);
    expect(other.sent).toEqual([]);
  });

  it('posts a Jira feed too, and a repeated delivery only once', async () => {
    for (const server of [a, b]) await turnOn(bot, server, 'dev');
    const [dev, other] = [a.channel('dev'), b.channel('dev')];
    await bot.command(manager(a), 'config dev add', { source: 'jira', target: 'SD', channel: dev });
    for (let i = 0; i < 2; i++) await bot.jira(createdIssue, { delivery: 'same' });
    await bot.runDueJobs();
    expect(dev.sent.map((m) => m.text)).toEqual([expect.stringContaining('SD-1 Write tests')]);
    expect(other.sent).toEqual([]);
  });

  it('rejects a webhook with a bad signature', async () => {
    expect((await bot.github('pull_request', mergedPr, { secret: 'wrong' })).statusCode).toBe(401);
  });

  it('greets and says goodbye only in the server someone joins or leaves', async () => {
    const [lobby, other] = [a.channel('lobby'), b.channel('lobby')];
    await bot.command(manager(a), 'config welcome join', { channel: lobby, message: 'Hi {user}, this is {server}', embed: false });
    await bot.command(manager(a), 'config welcome leave', { channel: lobby, message: 'Bye {username}' });

    const cy = bot.user('cy');
    for (const server of [a, b]) {
      const member = server.member(cy);
      await bot.memberJoins(member);
      await bot.memberLeaves(member);
    }
    expect(lobby.sent.map((m) => m.text)).toEqual([`Hi <@${cy.id}>, this is Alpha`, 'Bye cy']);
    expect(other.sent).toEqual([]);
  });

  it('runs a job when it is due, not before, in its own server', async () => {
    const blue = a.role('Blue');
    const ana = a.member('ana');
    const twin = b.member(ana.user, { roles: [b.role('Blue')] });
    const mod = a.member('mia', { permissions: PermissionFlagsBits.ManageRoles, rank: 50 });
    await bot.command(mod, 'temprole', { user: ana, role: blue, duration: '1h' });

    await bot.runDueJobs();
    expect(ana.roleNames).toEqual(['Blue']);

    await bot.runDueJobs(new Date(Date.now() + 61 * 60_000));
    expect(ana.roleNames).toEqual([]);
    expect(twin.roleNames).toEqual(['Blue']);
  });

  it('can only post in the servers it is still in', async () => {
    for (const server of [a, b]) await turnOn(bot, server, 'dev');
    const [devA, devB] = [a.channel('dev'), b.channel('dev')];
    for (const [server, channel] of [[a, devA], [b, devB]] as const) {
      await bot.command(manager(server), 'config dev add', { source: 'github', target: 'o/r', channel });
    }
    await bot.removedFrom(a);
    await bot.github('pull_request', mergedPr);
    await bot.runDueJobs();
    expect(devA.sent).toEqual([]);
    expect(devB.sent).toHaveLength(1);
  });

  it('reaches a server again once lobo is added back', async () => {
    await turnOn(bot, a, 'dev');
    const dev = a.channel('dev');
    await bot.command(manager(a), 'config dev add', { source: 'github', target: 'o/r', channel: dev });
    await bot.removedFrom(a);
    await bot.addedTo(a);
    await bot.github('pull_request', mergedPr);
    await bot.runDueJobs();
    expect(dev.sent).toHaveLength(1);
  });

  it('answers Atlassian requests from the test', async () => {
    for (const server of [a, b]) await turnOn(bot, server, 'team');
    bot.atlassian = (url) => {
      expect(url.searchParams.get('query')).toBe('ana@example.com');
      return Response.json([{ accountId: 'acc-ana', displayName: 'Ana', accountType: 'atlassian' }]);
    };
    const reply = await bot.command(a.member('ana'), 'team link', { jira: 'ana@example.com' });
    expect(reply.text).toContain('Linked');
    expect(reply.text).not.toContain("didn't match");
    expect((await bot.command(a.member('al'), 'team list')).text).toContain('Jira ✓');
    expect((await bot.command(b.member('ben'), 'team list')).text).toContain('Nobody yet.');
  });
});

describe('the test bot itself', () => {
  it('fails the test when something tries to reach the internet', async () => {
    const bot = await startBot();
    await bot.command(bot.server('Alpha').member('ana'), 'dog');
    await expect(bot.stop()).rejects.toThrow(/Unexpected request to https:/);
  });

  it('fails the test when a handler logs an error nobody expected', async () => {
    const bot = await startBot();
    const a = bot.server('Alpha');
    await turnOn(bot, a, 'dev');
    const dev = a.channel('dev');
    await bot.command(a.member('mia', { permissions: PermissionFlagsBits.ManageGuild }), 'config dev add', {
      source: 'github',
      target: 'o/r',
      channel: dev,
    });
    dev.failWith = new Error('Discord is down');
    await bot.github('pull_request', mergedPr);
    await bot.runDueJobs();
    await expect(bot.stop()).rejects.toThrow(/Discord is down/);
  });

  it('fails the test when a handler needs something the fake Discord is missing', async () => {
    const bot = await startBot();
    // Handlers often catch these and only log a warning.
    log.warn('something failed', new TypeError("Cannot read properties of undefined (reading 'create')"));
    await expect(bot.stop()).rejects.toThrow(/reading 'create'/);
  });

  it('runs jobs at the time it was given, so a repeating one moves on', async () => {
    const bot = await startBot();
    const a = bot.server('Alpha');
    await turnOn(bot, a, 'team');
    const mia = a.member('mia', { permissions: PermissionFlagsBits.ManageGuild });
    await bot.command(mia, 'standup config', { channel: a.channel('team'), time: '10am' });
    const { runAt } = await prisma.job.findFirstOrThrow();

    expect(await bot.runDueJobs(runAt)).toBe(1);
    expect(a.channel('team').sent).toHaveLength(1);
    expect(await bot.runDueJobs(runAt)).toBe(0);
    expect(vi.getMockedSystemTime()).toBeNull();
    await bot.stop();
  });

  it('refuses to run due jobs twice at the same time, since they share one clock', async () => {
    const bot = await startBot();
    const first = bot.runDueJobs(new Date('2030-01-01T00:00:00Z'));
    await expect(bot.runDueJobs()).rejects.toThrow(/already running/);
    await first;
    expect(vi.getMockedSystemTime()).toBeNull();
    await bot.stop();
  });

  it('runs every due job, however many there are', async () => {
    const bot = await startBot();
    const a = bot.server('Alpha');
    for (let i = 0; i < 60; i++) await bot.command(a.member(`m${i}`), 'remind set', { when: '1h', about: 'x' });
    await bot.runDueJobs(new Date(Date.now() + 61 * 60_000));
    expect(a.channel('general').sent).toHaveLength(60);
    await bot.stop();
  });

  it('fails the way Discord does for a deleted channel and a DM to a stranger', async () => {
    const bot = await startBot();
    const a = bot.server('Alpha');
    await turnOn(bot, a, 'dev');
    const mia = a.member('mia', { permissions: PermissionFlagsBits.ManageGuild });
    await bot.command(mia, 'config dev add', { source: 'github', target: 'o/r', channel: a.channel('dev') });
    a.channels.cache.delete(a.channel('dev').id);
    await bot.github('pull_request', mergedPr);
    await bot.runDueJobs();
    // lobo drops the feed only when Discord says the channel is gone.
    expect((await bot.command(mia, 'config dev list')).text).toContain('No feeds yet');
    await expect(bot.user('ana').send({ content: 'hi' })).rejects.toMatchObject({ code: 50278 });
    await bot.stop();
  });

  it('refuses messages that are too long for Discord', async () => {
    const bot = await startBot();
    await expect(bot.server('Alpha').channel('general').send({ content: 'x'.repeat(2001) })).rejects.toMatchObject({ code: 50035 });
    await bot.stop();
  });

  it('can click buttons that only have an emoji', async () => {
    const bot = await startBot();
    const a = bot.server('Alpha');
    await bot.command(a.member('mia', { permissions: PermissionFlagsBits.ManageGuild }), 'config suggestions channel', {
      channel: a.channel('ideas'),
      threads: false,
    });
    await bot.command(a.member('ana'), 'suggest', { idea: 'More dogs' });
    const [up] = a.channel('ideas').sent[0]!.buttons;
    expect((await bot.click(a.member('ben'), up!)).text).toContain('Vote counted');
    await bot.stop();
  });

  it('refuses commands and options Discord would never send', async () => {
    const bot = await startBot();
    const ana = bot.server('Alpha').member('ana');
    await expect(bot.command(ana, 'nope')).rejects.toThrow(/no command/i);
    await expect(bot.command(ana, 'reactionrole add', { message: 'x' })).rejects.toThrow(/needs the option emoji/);
    await expect(bot.command(ana, 'config dev add', { source: 'githb', target: 'o/r', channel: 'x' })).rejects.toThrow(/githb/);
    await expect(bot.command(ana, 'coinflip', { side: 'heads' })).rejects.toThrow(/has no option side/);
    await bot.stop();
  });
});

/** Team tools and feeds start off, so tests that use them turn them on first. */
const turnOn = (bot: TestBot, server: FakeServer, module: 'dev' | 'team') =>
  bot.command(server.member('mo', { permissions: PermissionFlagsBits.ManageGuild }), 'config modules enable', { module });

const panelNumber = (text: string): number => Number(/Panel #(\d+)/.exec(text)![1]);

const mergedPr = {
  action: 'closed',
  repository: { full_name: 'o/r' },
  pull_request: {
    number: 1,
    title: 'Ship it',
    html_url: 'https://github.com/o/r/pull/1',
    user: { login: 'gui' },
    merged: true,
    merged_by: { login: 'ana' },
    base: { ref: 'main' },
  },
};

const createdIssue = {
  webhookEvent: 'jira:issue_created',
  user: { accountId: 'acc-ana', displayName: 'Ana' },
  issue: {
    key: 'SD-1',
    self: 'https://example.atlassian.net/rest/api/2/issue/1',
    fields: { summary: 'Write tests', project: { key: 'SD' }, issuetype: { name: 'Task' } },
  },
};
