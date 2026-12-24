import { inspect } from 'node:util';
import { DiscordAPIError, PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db.js';
import type { Webhook } from '../src/modules/dev/lib/connections.js';
import { startBot, webhookIn, type TestBot } from './bot.js';
import { textOf, type FakeServer, type Payload } from './discord.js';

describe('private Jira feeds', () => {
  let bot: TestBot;
  let a: FakeServer;
  let b: FakeServer;

  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    b = bot.server('Beta');
    for (const server of [a, b]) await bot.turnOn(server, 'dev');
  });
  afterEach(() => bot.stop());

  const manager = (server: FakeServer) => server.member('mia', { permissions: PermissionFlagsBits.ManageGuild });

  it('lets two servers follow the same project without affecting each other', async () => {
    const [devA, devB] = [a.channel('dev'), b.channel('dev')];
    const hookA = await bot.followProject(manager(a), 'APP', devA);
    const hookB = await bot.followProject(manager(b), 'APP', devB);
    expect(hookA.url).not.toBe(hookB.url);
    expect(hookA.secret).not.toBe(hookB.secret);
    for (const mixed of [{ url: hookA.url, secret: hookB.secret }, { url: hookB.url, secret: hookA.secret }]) {
      expect((await bot.jira(mixed, created('Mixed'))).statusCode).toBe(401);
    }

    expect((await bot.jira(hookA, created('Only for Alpha'))).statusCode).toBe(202);
    await bot.runDueJobs();
    expect(devA.sent.map((m) => m.text)).toEqual([expect.stringContaining('Only for Alpha')]);
    expect(devB.sent).toEqual([]);

    expect((await bot.jira(hookB, created('Only for Beta'))).statusCode).toBe(202);
    await bot.runDueJobs();
    expect(devA.sent).toHaveLength(1);
    expect(devB.sent.map((m) => m.text)).toEqual([expect.stringContaining('Only for Beta')]);
  });

  it('replaces the address and secret, and the old ones stop working', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    const old = await bot.followProject(mia, 'APP', dev);
    const other = await bot.followProject(manager(b), 'APP', b.channel('dev'));
    const github = await bot.followRepo(mia, 'o/r', dev);

    const reply = await bot.command(mia, 'config dev reconnect', { source: 'jira' });
    expect(reply.ephemeral).toBe(true);
    expect(reply.text).toContain('replace its URL and secret');
    const fresh = webhookIn(reply);
    for (const stale of [old, { url: old.url, secret: fresh.secret }, { url: fresh.url, secret: old.secret }]) {
      expect((await bot.jira(stale, created('Old'))).statusCode).toBe(401);
    }
    expect((await bot.jira(fresh, created('New'))).statusCode).toBe(202);
    expect((await bot.jira(other, created('Beta'))).statusCode).toBe(202);
    expect((await bot.github(github, 'ping', {})).statusCode).toBe(200);
    await bot.runDueJobs();
    expect(dev.sent.map((m) => m.text)).toEqual([expect.stringContaining('New')]);
    expect(b.channel('dev').sent).toHaveLength(1);
  });

  it('serves several projects with one webhook, and ignores projects the server does not follow', async () => {
    const [mia, dev, web] = [manager(a), a.channel('dev'), a.channel('web')];
    await bot.turnOn(a, 'team');
    const hook = await bot.followProject(mia, 'APP', dev);
    const second = await bot.command(mia, 'config dev add', { source: 'jira', target: 'web', channel: web });
    expect(webhookIn(second)).toEqual(hook);
    // The webhook is already in Jira, so the filter is what's missing.
    expect(second.text).toContain(`Jira **WEB** posts in <#${web.id}> once this server's webhook in Jira has the filter from step 3`);
    expect(second.text).toContain('project in ("APP", "WEB")');

    expect((await bot.jira(hook, created('Third', 'OPS'))).json()).toEqual({ duplicate: false, stored: 0, queued: 0 });
    await bot.jira(hook, created('First'));
    await bot.jira(hook, created('Second', 'WEB'));
    await bot.runDueJobs();
    expect(dev.sent.map((m) => m.text)).toEqual([expect.stringContaining('First')]);
    expect(web.sent.map((m) => m.text)).toEqual([expect.stringContaining('Second')]);
    expect(await prisma.feedEvent.count()).toBe(2);
  });

  it('lists a project, and stops posting it once its feed is removed', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    const hook = await bot.followProject(mia, 'APP', dev);
    expect((await bot.command(mia, 'config dev list')).text).toContain(`Jira **APP** → <#${dev.id}>`);
    expect((await bot.command(manager(b), 'config dev list')).text).not.toContain('APP');

    const other = await bot.followProject(manager(b), 'APP', b.channel('dev'));
    const removed = await bot.command(mia, 'config dev remove', { source: 'jira', target: 'APP' });
    expect(removed.text).toContain("take it out of the webhook's JQL filter");
    expect((await bot.command(mia, 'config dev list')).text).not.toContain('APP');
    expect((await bot.jira(hook, created('Gone'))).json()).toMatchObject({ stored: 0 });
    expect((await bot.jira(other, created('Still here'))).json()).toMatchObject({ stored: 1 });
    await bot.runDueJobs();
    expect(dev.sent).toEqual([]);
    expect(b.channel('dev').sent.map((m) => m.text)).toEqual([expect.stringContaining('Still here')]);
  });

  it('can still show a new secret with as many and as long project keys as it accepts', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    const key = (i: number, length: number) => `P${i}`.padEnd(length, 'X');
    const tooLong = await bot.command(mia, 'config dev add', { source: 'jira', target: key(0, 101), channel: dev });
    expect(tooLong.text).toMatch(/Jira project key/);
    for (let i = 0; i < 25; i++) await bot.followProject(mia, key(i, 100), dev);
    const reply = await bot.command(mia, 'config dev reconnect', { source: 'jira' });
    expect(webhookIn(reply).secret).toBeTruthy();
    expect(reply.text).toContain(key(24, 100));
    expect((await bot.command(mia, 'config dev list')).text).toContain(key(24, 100));
  });

  it('shows the address, secret and steps only to the manager who ran the command', async () => {
    const [mia, dev, news] = [manager(a), a.channel('dev'), a.channel('news')];
    const added = await bot.command(mia, 'config dev add', { source: 'jira', target: 'APP', channel: dev });
    expect(added.ephemeral).toBe(true);
    for (const step of ['Settings → System → WebHooks', 'Jira admin', 'project in ("APP")', 'created and updated']) {
      expect(added.text).toContain(step);
    }
    expect(added.text).not.toMatch(/github|repo/i);
    // Another server's webhook can be in the same Jira, and pasting over that one would cut it off.
    expect(added.text).toContain("edit this server's if it already has one");
    const hook = webhookIn(added);

    const moved = await bot.command(mia, 'config dev add', { source: 'jira', target: 'APP', channel: news });
    expect(moved.text).toContain('Moved from its old channel');
    const seen = [
      moved.text,
      (await bot.command(mia, 'config dev list')).text,
      (await bot.command(mia, 'config view')).text,
      (await bot.command(manager(b), 'config dev list')).text,
      ...[...a.channels.cache.values(), ...b.channels.cache.values()].flatMap((c) => c.sent.map((m) => m.text)),
    ];
    for (const text of seen) {
      expect(text).not.toContain(hook.secret);
      expect(text).not.toContain(address(hook));
    }
    expect((await bot.command(a.member('ana'), 'config dev reconnect', { source: 'jira' })).text).toMatch(/don't have permission/);
    expect((await bot.jira(hook, created('Still works'))).statusCode).toBe(202);
  });

  it('shows the webhook when it moves a feed from before that was never connected', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    await prisma.devFeed.create({ data: { guildId: a.id, source: 'jira', key: 'APP', channelId: a.channel('old').id } });
    const hook = await bot.followProject(mia, 'APP', dev);
    await bot.jira(hook, created('Moved'));
    await bot.runDueJobs();
    expect(dev.sent).toHaveLength(1);
  });

  it('puts only Jira projects in the filter of a server that follows repos too', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    await bot.followRepo(mia, 'o/r', dev);
    for (const reply of [
      await bot.command(mia, 'config dev add', { source: 'jira', target: 'APP', channel: dev }),
      await bot.command(mia, 'config dev reconnect', { source: 'jira' }),
    ]) {
      expect(reply.text).toContain('`project in ("APP")`');
    }
  });

  it('says what is still missing when it reconnects a server without projects', async () => {
    const reply = await bot.command(manager(a), 'config dev reconnect', { source: 'jira' });
    expect(reply.text).toContain('/config dev add');
    expect(reply.text).toContain('for example `project in ("APP")`');
    expect(webhookIn(reply).url).toContain('/webhooks/jira/');
  });

  it('keeps the address and secret out of the logs when Discord refuses the reply', async () => {
    let tried: Webhook | undefined;
    bot.refuseReply = (json) => {
      tried = webhookIn({ text: textOf(json as Payload) });
      return new DiscordAPIError({ code: 10062, message: 'Unknown interaction' }, 10062, 404, 'POST', 'https://discord.com/api/interactions/1/interaction-token/callback', { files: undefined, body: json });
    };
    const reply = await bot.command(manager(a), 'config dev add', { source: 'jira', target: 'APP', channel: a.channel('dev') });
    expect(tried).toBeDefined();
    expect(reply.text).toContain('/config dev reconnect source:Jira');
    expect(reply.text).toContain('the webhook in Jira would need the new ones');
    expect(reply.ephemeral).toBe(true);
    const logged = inspect(bot.logs, { depth: null });
    expect(logged).toContain('10062');
    for (const secret of [tried!.secret, address(tried!), 'interaction-token']) expect(logged).not.toContain(secret);
  });

  it('refuses a GitHub webhook used for Jira, and the other way around', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    const jira = await bot.followProject(mia, 'APP', dev);
    const github = await bot.followRepo(mia, 'o/r', dev);
    expect(jira.secret).not.toBe(github.secret);
    const jiraAddress = (url: string) => url.replace('/github/', '/jira/');
    const githubAddress = (url: string) => url.replace('/jira/', '/github/');
    const answers = [
      await bot.jira({ url: jiraAddress(github.url), secret: github.secret }, created('x')),
      await bot.jira({ url: jiraAddress(github.url), secret: jira.secret }, created('x')),
      await bot.jira({ url: jira.url, secret: github.secret }, created('x')),
      await bot.github({ url: githubAddress(jira.url), secret: jira.secret }, 'ping', {}),
      await bot.github({ url: github.url, secret: jira.secret }, 'ping', {}),
      // The right address and secret, but signed the way the other source does it.
      await bot.jira(github, created('x')),
      await bot.github(jira, 'ping', {}),
    ];
    expect(answers.map((res) => res.statusCode)).toEqual(answers.map(() => 401));
    expect(new Set(answers.map((res) => res.body)).size).toBe(1);
    await bot.runDueJobs();
    expect(dev.sent).toEqual([]);
  });

  it('posts a repeated delivery once per server, even under a new delivery id', async () => {
    const [devA, devB] = [a.channel('dev'), b.channel('dev')];
    const once = created('Once');
    for (const hook of [await bot.followProject(manager(a), 'APP', devA), await bot.followProject(manager(b), 'APP', devB)]) {
      expect((await bot.jira(hook, once, { delivery: 'same' })).statusCode).toBe(202);
      const again = await bot.jira(hook, once, { delivery: 'same' });
      expect(again.statusCode).toBe(200);
      expect(again.json()).toMatchObject({ duplicate: true });
      expect((await bot.jira(hook, once, { delivery: 'replayed' })).json()).toMatchObject({ duplicate: true });
    }
    await bot.runDueJobs();
    expect(devA.sent).toHaveLength(1);
    expect(devB.sent).toHaveLength(1);
  });

  it('posts the same change again when it really happens again', async () => {
    const dev = a.channel('dev');
    const hook = await bot.followProject(manager(a), 'APP', dev);
    const move = (from: string, to: string) => updated('Task', [{ field: 'status', fromString: from, toString: to }]);
    for (const change of [move('To Do', 'Done'), move('Done', 'To Do'), move('To Do', 'Done')]) {
      expect((await bot.jira(hook, change)).json()).toMatchObject({ stored: 1, queued: 1 });
    }
    await bot.runDueJobs();
    expect(dev.sent).toHaveLength(3);
  });

  it('answers with something Jira retries when it is busy or broken, and stores the retry once', async () => {
    const hook = await bot.followProject(manager(a), 'APP', a.channel('dev'));
    const change = created('Retried');
    await prisma.$executeRawUnsafe('ALTER TABLE "FeedEvent" RENAME TO "away"');
    try {
      const res = await bot.jira(hook, change, { delivery: 'r1' });
      expect(res.statusCode).toBe(500);
      const shown = inspect(bot.logs, { depth: null }) + res.body;
      for (const secret of [hook.secret, address(hook)]) expect(shown).not.toContain(secret);
      expect(bot.errors).not.toEqual([]);
      bot.errors.length = 0;
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "away" RENAME TO "FeedEvent"');
    }
    expect((await bot.jira(hook, change, { delivery: 'r1' })).json()).toMatchObject({ stored: 1 });
  });

  it('gives Jira its own limits, so a bulk edit does not hold up GitHub or another server', async () => {
    const jira = await bot.followProject(manager(a), 'APP', a.channel('dev'));
    const github = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const other = await bot.followProject(manager(b), 'APP', b.channel('dev'));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      for (let i = 0; i < 6; i++) expect((await bot.post(jira.url, 'x'.repeat(5 * 1024 * 1024), {})).statusCode).toBe(401);
      expect((await bot.jira(jira, created('Late'))).statusCode).toBe(429);
      expect((await bot.jira(other, created('Fine'))).statusCode).toBe(202);
      expect((await bot.github(github, 'ping', {})).statusCode).toBe(200);
      vi.setSystemTime(Date.now() + 60_000);
      expect((await bot.jira(jira, created('Later'))).statusCode).toBe(202);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a request that is too big like a bad signature, and logs why without the address', async () => {
    const hook = await bot.followProject(manager(a), 'APP', a.channel('dev'));
    const big = await bot.jira(hook, created('x'.repeat(5 * 1024 * 1024)));
    const wrong = await bot.jira({ ...hook, secret: 'wrong' }, created('x'));
    expect([big.statusCode, big.body]).toEqual([wrong.statusCode, wrong.body]);
    expect(big.statusCode).toBe(401);
    const logged = inspect(bot.logs, { depth: null });
    expect(logged).toContain('FST_ERR_CTP_BODY_TOO_LARGE');
    expect(logged).not.toContain(address(hook));
  });

  it('takes no more from one delivery than a real update has, so it can’t hold up other servers', async () => {
    const hook = await bot.followProject(manager(a), 'APP', a.channel('dev'));
    const flood = updated('Flood', Array.from({ length: 20_000 }, () => ({ field: 'status', fromString: 'To Do', toString: 'Done' })));
    expect((await bot.jira(hook, flood)).json()).toEqual({ duplicate: false, stored: 10, queued: 10 });

    // A big update with everything else in it still posts what matters.
    const fields = Array.from({ length: 500 }, (_, i) => ({ field: `Field ${i}`, fromString: null, toString: 'x' }));
    const real = updated('Real', [...fields, { field: 'status', fromString: 'To Do', toString: 'Done' }, { field: 'assignee', toString: 'Ana' }]);
    expect((await bot.jira(hook, real)).json()).toMatchObject({ stored: 2 });
  });

  it('does not keep other servers waiting while one sends a huge project key', async () => {
    const hook = await bot.followProject(manager(a), 'APP', a.channel('dev'));
    const other = await bot.followProject(manager(b), 'APP', b.channel('dev'));
    // Each of these becomes three characters in upper case, which made the key slow to look up for every change.
    const key = 'ΐ'.repeat(2_400_000);
    const changes = Array.from({ length: 10 }, () => ({ field: 'status', fromString: 'To Do', toString: 'Done' }));
    const huge = { ...updated('Huge', changes), issue: { ...issue('Huge', 'APP'), fields: { ...issue('Huge', 'APP').fields, project: { key } } } };

    const flood = bot.jira(hook, huge);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const start = performance.now();
    expect((await bot.jira(other, created('Fine'))).json()).toMatchObject({ stored: 1 });
    // It takes a few milliseconds, and took several seconds before.
    expect(performance.now() - start).toBeLessThan(1_500);
    expect((await flood).json()).toEqual({ duplicate: false, stored: 0, queued: 0 });
  });

  it('posts a move even next to a change it can’t read', async () => {
    const hook = await bot.followProject(manager(a), 'APP', a.channel('dev'));
    const items: unknown[] = [null, 'x', {}, { field: 7 }, { field: 'Points', toString: 5 }, { field: 'assignee', toString: 5 }];
    const res = await bot.jira(hook, updated('Task', [...items, { field: 'status', fromString: 'To Do', toString: 'Done' }]));
    expect(res.json()).toMatchObject({ stored: 1 });
  });

  it('counts only the issues a server received in its progress', async () => {
    for (const server of [a, b]) {
      await bot.turnOn(server, 'team');
      await bot.command(server.member('ana'), 'team link', { jira: 'https://team.atlassian.net/jira/people/712020:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
    }
    const hook = await bot.followProject(manager(a), 'APP', a.channel('dev'));
    await bot.followProject(manager(b), 'APP', b.channel('dev'));
    await bot.jira(hook, updated('Task', [{ field: 'status', fromString: 'To Do', toString: 'Done' }]));
    // Progress counts events from before the command, so let the clock move past the last one.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const progress = async (server: FakeServer) => (await bot.command(server.member('ana'), 'progress')).text;
    expect(await progress(a)).toContain('1 done in Jira');
    expect(await progress(b)).toContain('0 done in Jira');
  });

  it('has no shared Jira address anymore', async () => {
    const res = await bot.jira({ url: 'https://lobo.test/webhooks/jira', secret: 'jira-secret' }, created('x'));
    expect(res.statusCode).toBe(404);
  });

  it('tells a server with feeds from before that Jira needs connecting, until it is', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    await prisma.devFeed.create({ data: { guildId: a.id, source: 'jira', key: 'APP', channelId: dev.id } });
    const before = (await bot.command(mia, 'config dev list')).text;
    expect(before).toContain("Jira isn't connected");
    expect(before).toContain('/config dev reconnect source:Jira');
    expect(before).not.toContain('/webhooks/jira');

    const hook = webhookIn(await bot.command(mia, 'config dev reconnect', { source: 'jira' }));
    expect((await bot.command(mia, 'config dev list')).text).not.toContain("isn't connected");
    expect((await bot.jira(hook, created('Back'))).statusCode).toBe(202);
    await bot.runDueJobs();
    expect(dev.sent).toHaveLength(1);
  });

  it('posts a move even when another change in the same update leaves out its new value', async () => {
    const dev = a.channel('dev');
    const hook = await bot.followProject(manager(a), 'APP', dev);
    const update = updated('Moved', [
      { field: 'Rank', fromString: '' },
      { field: 'status', fromString: 'To Do', toString: 'Done' },
      { field: 'assignee', fromString: 'Ana' },
    ]);
    expect((await bot.jira(hook, update)).json()).toMatchObject({ stored: 2 });
    await bot.runDueJobs();
    expect(dev.sent.map((m) => m.text)).toEqual([expect.stringContaining('To Do → Done'), expect.stringContaining('Unassigned')]);
  });
});

const address = (hook: Webhook): string => hook.url.split('/').at(-1)!;

/** The clock Jira puts in every body, so no two changes look the same. */
let timestamp = 1_798_000_000_000;

const issue = (summary: string, project: string) => ({
  id: '10001',
  self: 'https://team.atlassian.net/rest/api/2/issue/10001',
  key: `${project}-1`,
  fields: {
    summary,
    project: { key: project },
    issuetype: { name: 'Task' },
    status: { name: 'Done', statusCategory: { key: 'done' } },
  },
});
const user = { accountId: '712020:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', displayName: 'Ana' };

const created = (summary: string, project = 'APP') => ({
  timestamp: ++timestamp,
  webhookEvent: 'jira:issue_created',
  issue_event_type_name: 'issue_created',
  user,
  issue: issue(summary, project),
});

const updated = (summary: string, items: unknown[], project = 'APP') => ({
  timestamp: ++timestamp,
  webhookEvent: 'jira:issue_updated',
  issue_event_type_name: 'issue_generic',
  user,
  issue: issue(summary, project),
  changelog: { id: String(timestamp), items },
});
