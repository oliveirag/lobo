import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    expect(inA.text).toMatch(/disabled in this server/);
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

  it('posts a webhook event only in the server that follows it, once the job is due', async () => {
    const [dev, other] = [a.channel('dev'), b.channel('dev')];
    await bot.command(manager(a), 'config dev add', { source: 'github', target: 'o/r', channel: dev });

    const res = await bot.github('pull_request', mergedPr);
    expect(res.statusCode).toBe(202);
    expect(dev.sent).toEqual([]);

    await bot.runDueJobs();
    expect(dev.sent.map((m) => m.text)).toEqual([expect.stringContaining('Ship it')]);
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

  it('stops reaching a server once lobo is removed from it', async () => {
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

  it('answers Atlassian requests from the test', async () => {
    bot.atlassian = (url) => {
      expect(url.searchParams.get('query')).toBe('ana@example.com');
      return Response.json([{ accountId: 'acc-ana', displayName: 'Ana', accountType: 'atlassian' }]);
    };
    const reply = await bot.command(a.member('ana'), 'team link', { jira: 'ana@example.com' });
    expect(reply.text).toContain('Linked');
    expect(reply.text).not.toContain("didn't match");
    expect((await bot.command(b.member('ben'), 'team list')).text).not.toContain('ana@example.com');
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

  it('refuses commands and options Discord would never send', async () => {
    const bot = await startBot();
    const ana = bot.server('Alpha').member('ana');
    await expect(bot.command(ana, 'nope')).rejects.toThrow(/no command/i);
    await expect(bot.command(ana, 'reactionrole add', { message: 'x' })).rejects.toThrow(/needs the option emoji/);
    await expect(bot.command(ana, 'coinflip', { side: 'heads' })).rejects.toThrow(/has no option side/);
    await bot.stop();
  });
});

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
