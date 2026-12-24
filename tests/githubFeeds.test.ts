import { Readable } from 'node:stream';
import { inspect } from 'node:util';
import { DiscordAPIError, PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db.js';
import type { Webhook } from '../src/modules/dev/lib/connections.js';
import { signBody } from '../src/modules/dev/lib/signature.js';
import { startBot, webhookIn, type TestBot } from './bot.js';
import { textOf, type FakeServer, type Payload } from './discord.js';

describe('private GitHub feeds', () => {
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

  /** Progress counts events from before the command, so let the clock move past the last one. */
  async function progress(server: FakeServer): Promise<string> {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return (await bot.command(server.member('ana'), 'progress')).text;
  }

  it('lets two servers follow the same repo without affecting each other', async () => {
    const [devA, devB] = [a.channel('dev'), b.channel('dev')];
    const hookA = await bot.followRepo(manager(a), 'o/r', devA);
    const hookB = await bot.followRepo(manager(b), 'o/r', devB);
    expect(hookA.url).not.toBe(hookB.url);
    expect(hookA.secret).not.toBe(hookB.secret);
    for (const mixed of [{ url: hookA.url, secret: hookB.secret }, { url: hookB.url, secret: hookA.secret }]) {
      expect((await bot.github(mixed, 'pull_request', mergedPr('Mixed'))).statusCode).toBe(401);
    }

    expect((await bot.github(hookA, 'pull_request', mergedPr('Only for Alpha'))).statusCode).toBe(202);
    await bot.runDueJobs();
    expect(devA.sent.map((m) => m.text)).toEqual([expect.stringContaining('Only for Alpha')]);
    expect(devB.sent).toEqual([]);

    expect((await bot.github(hookB, 'pull_request', mergedPr('Only for Beta'))).statusCode).toBe(202);
    await bot.runDueJobs();
    expect(devA.sent).toHaveLength(1);
    expect(devB.sent.map((m) => m.text)).toEqual([expect.stringContaining('Only for Beta')]);
  });

  it('replaces the address and secret, and the old ones stop working', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    const old = await bot.followRepo(mia, 'o/r', dev);
    const other = await bot.followRepo(manager(b), 'o/r', b.channel('dev'));

    const reply = await bot.command(mia, 'config dev reconnect', { source: 'github' });
    expect(reply.ephemeral).toBe(true);
    const fresh = webhookIn(reply);
    expect(fresh.url).not.toBe(old.url);
    expect(fresh.secret).not.toBe(old.secret);

    for (const stale of [old, { url: old.url, secret: fresh.secret }, { url: fresh.url, secret: old.secret }]) {
      expect((await bot.github(stale, 'pull_request', mergedPr('Old'))).statusCode).toBe(401);
    }
    expect((await bot.github(fresh, 'pull_request', mergedPr('New'))).statusCode).toBe(202);
    expect((await bot.github(other, 'pull_request', mergedPr('Beta'))).statusCode).toBe(202);
    await bot.runDueJobs();
    expect(dev.sent.map((m) => m.text)).toEqual([expect.stringContaining('New')]);
    expect(b.channel('dev').sent).toHaveLength(1);
  });

  it('tells a server with feeds from before that GitHub needs connecting, until it is', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    await prisma.devFeed.create({ data: { guildId: a.id, source: 'github', key: 'o/r', channelId: dev.id } });
    const hint = '/config dev reconnect source:GitHub';
    expect((await bot.command(mia, 'config dev list')).text).toContain(hint);

    const hook = webhookIn(await bot.command(mia, 'config dev reconnect', { source: 'github' }));
    expect((await bot.command(mia, 'config dev list')).text).not.toContain(hint);
    expect((await bot.github(hook, 'pull_request', mergedPr('Back'))).statusCode).toBe(202);
    await bot.runDueJobs();
    expect(dev.sent).toHaveLength(1);
  });

  it('keeps the address and secret out of the logs when Discord refuses the reply', async () => {
    let tried: Webhook | undefined;
    bot.refuseReply = (json) => {
      tried = webhookIn({ text: textOf(json as Payload) });
      return new DiscordAPIError({ code: 10062, message: 'Unknown interaction' }, 10062, 404, 'POST', 'https://discord.com/api/interactions/1/interaction-token/callback', { files: undefined, body: json });
    };
    const reply = await bot.command(manager(a), 'config dev add', { source: 'github', target: 'o/r', channel: a.channel('dev') });
    expect(tried).toBeDefined();
    expect(reply.text).toContain('/config dev reconnect source:GitHub');
    expect(reply.ephemeral).toBe(true);
    const logged = inspect(bot.logs, { depth: null });
    expect(logged).toContain('10062');
    for (const secret of [tried!.secret, address(tried!), 'interaction-token']) expect(logged).not.toContain(secret);
  });

  it('serves several repos with one webhook, and ignores repos the server does not follow', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    await bot.turnOn(a, 'team');
    const hook = await bot.followRepo(mia, 'o/r', dev);
    expect(await bot.followRepo(mia, 'o/second', dev)).toEqual(hook);

    const res = await bot.github(hook, 'pull_request', mergedPr('Third', 'o/third'));
    expect(res.json()).toEqual({ duplicate: false, stored: 0, queued: 0 });
    await bot.github(hook, 'pull_request', mergedPr('First'));
    await bot.github(hook, 'pull_request', mergedPr('Second', 'o/second'));
    await bot.runDueJobs();
    expect(dev.sent.map((m) => m.text)).toEqual([expect.stringContaining('First'), expect.stringContaining('Second')]);

    // Following it later doesn't bring back what was sent before.
    await bot.followRepo(mia, 'o/third', dev);
    expect(await progress(a)).toContain('2 merged');
  });

  it('shows nothing to a server that only names someone else’s repo', async () => {
    const hook = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    await bot.followRepo(manager(b), 'o/r', b.channel('dev'));
    await bot.turnOn(b, 'team');
    await bot.github(hook, 'pull_request', mergedPr('Private'));
    await bot.runDueJobs();
    expect(b.channel('dev').sent).toEqual([]);
    expect(await progress(b)).toContain('0 merged');
  });

  it('shows the address, secret and steps only to the manager who ran the command', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    const added = await bot.command(mia, 'config dev add', { source: 'github', target: 'o/r', channel: dev });
    expect(added.ephemeral).toBe(true);
    for (const step of ['Add webhook', 'application/json', 'Pull requests, Pull request reviews, Workflow runs, Releases and Pushes']) {
      expect(added.text).toContain(step);
    }
    const hook = webhookIn(added);

    const moved = await bot.command(mia, 'config dev add', { source: 'github', target: 'o/r', channel: a.channel('news') });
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
    const ana = a.member('ana');
    expect((await bot.command(ana, 'config dev reconnect', { source: 'github' })).text).toMatch(/don't have permission/);
    expect((await bot.github(hook, 'pull_request', mergedPr('Still works'))).statusCode).toBe(202);
  });

  it('answers an unknown address like a bad signature', async () => {
    const hook = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const wrong = { ...hook, secret: 'not-the-secret' };
    const badSignature = await bot.github(wrong, 'pull_request', mergedPr('x'));
    const made = 'https://lobo.test/webhooks/github/' + 'A'.repeat(43);
    const answers = [
      await bot.github({ url: made, secret: hook.secret }, 'pull_request', mergedPr('x')),
      await bot.github({ url: hook.url.toUpperCase().replace(/^.*GITHUB\//, 'https://lobo.test/webhooks/github/'), secret: hook.secret }, 'pull_request', mergedPr('x')),
      await bot.post(hook.url, JSON.stringify(mergedPr('x')), { 'content-type': 'application/json', 'x-github-event': 'push', 'x-github-delivery': 'n' }),
      await bot.post(hook.url, 'payload=%7B%7D', { 'content-type': 'application/x-www-form-urlencoded' }),
      await bot.post(hook.url, '', {}),
      await bot.post(hook.url, 'x', { 'content-type': 'application/json', 'content-length': String(6 * 1024 * 1024) }),
    ];
    expect(badSignature.statusCode).toBe(401);
    const comparable = (res: typeof badSignature) => {
      const { date: _date, ...headers } = res.headers;
      return { status: res.statusCode, body: res.body, headers };
    };
    for (const answer of answers) expect(comparable(answer)).toEqual(comparable(badSignature));
    expect(inspect(bot.logs)).toContain('FST_ERR_CTP_BODY_TOO_LARGE');
    expect(inspect(bot.logs, { depth: null })).not.toContain(address(hook));
    await bot.runDueJobs();
    expect(a.channel('dev').sent).toEqual([]);
  });

  it('refuses an unknown address before reading what it sent', async () => {
    let read = false;
    const body = new Readable({
      read() {
        read = true;
        this.push('{}');
        this.push(null);
      },
    });
    const headers = { 'content-type': 'application/json', 'content-length': '2' };
    const res = await bot.post('https://lobo.test/webhooks/github/' + 'A'.repeat(43), body, headers);
    expect(res.statusCode).toBe(401);
    expect(read).toBe(false);
  });

  it('limits how many requests each connection takes per minute', async () => {
    const hookA = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const hookB = await bot.followRepo(manager(b), 'o/r', b.channel('dev'));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      const statuses = new Set<number>();
      for (let i = 0; i < 300; i++) statuses.add((await bot.github({ ...hookA, secret: 'guess' }, 'push', {})).statusCode);
      expect([...statuses]).toEqual([401]);
      expect((await bot.github(hookA, 'pull_request', mergedPr('Late'))).statusCode).toBe(429);
      expect((await bot.github(hookB, 'pull_request', mergedPr('Fine'))).statusCode).toBe(202);
      vi.setSystemTime(Date.now() + 60_000);
      expect((await bot.github(hookA, 'pull_request', mergedPr('Later'))).statusCode).toBe(202);
    } finally {
      vi.useRealTimers();
    }
  });

  it('limits how much each connection sends per minute', async () => {
    const hookA = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const hookB = await bot.followRepo(manager(b), 'o/r', b.channel('dev'));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      const big = 'x'.repeat(5 * 1024 * 1024);
      for (let i = 0; i < 6; i++) expect((await bot.post(hookA.url, big, {})).statusCode).toBe(401);
      expect((await bot.github(hookA, 'pull_request', mergedPr('Late'))).statusCode).toBe(429);
      expect((await bot.github(hookB, 'pull_request', mergedPr('Fine'))).statusCode).toBe(202);
      vi.setSystemTime(Date.now() + 60_000);
      expect((await bot.github(hookA, 'pull_request', mergedPr('Later'))).statusCode).toBe(202);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts what really arrives, not the size a request claims', async () => {
    const hook = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const headers = (body: string) => ({
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': signBody('any', body),
      'x-hub-signature-256': signBody(hook.secret, body),
    });
    // A proxy may leave the size out.
    const send = (body: string) => bot.post(hook.url, Readable.from([Buffer.from(body)]), headers(body));
    for (let i = 0; i < 10; i++) expect((await send(JSON.stringify(mergedPr(`Small ${i}`)))).statusCode).toBe(202);
    for (let i = 0; i < 10; i++) {
      const res = await bot.post(hook.url, 'x', { 'content-type': 'application/json', 'content-length': String(6 * 1024 * 1024) });
      expect(res.statusCode).toBe(401);
    }
    expect((await send(JSON.stringify(mergedPr('Still fits')))).statusCode).toBe(202);

    for (let i = 0; i < 5; i++) expect((await send('x'.repeat(5 * 1024 * 1024))).statusCode).toBe(400);
    expect((await send('x'.repeat(5 * 1024 * 1024))).statusCode).toBe(429);
  });

  it('keeps an event whose long title is cut in the middle of an emoji', async () => {
    const dev = a.channel('dev');
    const hook = await bot.followRepo(manager(a), 'o/r', dev);
    // With "#1 " in front, the cut lands between the two halves of the first emoji.
    const res = await bot.github(hook, 'pull_request', mergedPr(`${'x'.repeat(251)}🎉🎉`));
    expect(res.json()).toMatchObject({ stored: 1, queued: 1 });
    await bot.runDueJobs();
    expect(dev.sent.map((m) => m.text)).toEqual([expect.stringContaining(`${'x'.repeat(251)}…`)]);
  });

  it('shows the same webhook again when a repo is added again', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    const works = await bot.followRepo(mia, 'o/r', dev);
    bot.refuseReply = () => new Error('Discord is down');
    const lost = await bot.command(mia, 'config dev add', { source: 'github', target: 'o/second', channel: dev });
    expect(lost.text).toMatch(/run the same command again/i);

    const again = await bot.command(mia, 'config dev add', { source: 'github', target: 'o/second', channel: dev });
    expect(webhookIn(again)).toEqual(works);
    expect(again.ephemeral).toBe(true);
    expect((await bot.github(works, 'pull_request', mergedPr('Still works'))).statusCode).toBe(202);
  });

  it('says the old webhook is gone when it can’t show the new one', async () => {
    const mia = manager(a);
    const old = await bot.followRepo(mia, 'o/r', a.channel('dev'));
    bot.refuseReply = () => new Error('Discord is down');
    const lost = await bot.command(mia, 'config dev reconnect', { source: 'github' });
    expect(lost.text).toMatch(/already stopped working/);
    expect(lost.text).not.toMatch(/see them/);
    expect((await bot.github(old, 'pull_request', mergedPr('Old'))).statusCode).toBe(401);
  });

  it('says what is still missing when it reconnects a server without repos', async () => {
    const mia = manager(a);
    expect((await bot.command(mia, 'config dev reconnect', { source: 'github' })).text).toContain('/config dev add');
    await bot.followRepo(mia, 'o/r', a.channel('dev'));
    expect((await bot.command(mia, 'config dev reconnect', { source: 'github' })).text).not.toContain('/config dev add');
  });

  it('posts a repeated delivery once per server, even under a new delivery id', async () => {
    const [devA, devB] = [a.channel('dev'), b.channel('dev')];
    const hookA = await bot.followRepo(manager(a), 'o/r', devA);
    const hookB = await bot.followRepo(manager(b), 'o/r', devB);
    for (const hook of [hookA, hookB]) {
      expect((await bot.github(hook, 'pull_request', mergedPr('Once'), { delivery: 'same' })).statusCode).toBe(202);
      expect((await bot.github(hook, 'pull_request', mergedPr('Once'), { delivery: 'same' })).json()).toMatchObject({ duplicate: true });
      expect((await bot.github(hook, 'pull_request', mergedPr('Once'), { delivery: 'replayed' })).json()).toMatchObject({ duplicate: true });
    }
    await bot.runDueJobs();
    expect(devA.sent).toHaveLength(1);
    expect(devB.sent).toHaveLength(1);
  });

  it('says "back to green" only after a failure the same server saw', async () => {
    const [devA, devB] = [a.channel('dev'), b.channel('dev')];
    const hookA = await bot.followRepo(manager(a), 'o/r', devA);
    const hookB = await bot.followRepo(manager(b), 'o/r', devB);
    await bot.github(hookA, 'workflow_run', ciRun('failure', 1));
    await bot.github(hookB, 'workflow_run', ciRun('success', 2));
    await bot.github(hookA, 'workflow_run', ciRun('success', 2));
    await bot.runDueJobs();
    expect(devA.sent.map((m) => m.text)).toEqual([expect.stringContaining('CI #1 failed'), expect.stringContaining('CI #2 is passing again')]);
    expect(devB.sent).toEqual([]);
  });

  it('counts only the events a server received in its progress', async () => {
    for (const server of [a, b]) await bot.turnOn(server, 'team');
    const hookA = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const hookB = await bot.followRepo(manager(b), 'o/r', b.channel('dev'));
    await bot.github(hookA, 'pull_request', mergedPr('One'));
    await bot.github(hookA, 'pull_request', mergedPr('Two'));
    await bot.github(hookB, 'pull_request', mergedPr('Three'));
    expect(await progress(a)).toContain('2 merged');
    expect(await progress(b)).toContain('1 merged');
  });

  it('stops working for a replaced secret even when the request started before', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    const hook = await bot.followRepo(mia, 'o/r', dev);
    const payload = JSON.stringify(mergedPr('Slow'));
    const command = () => bot.command(mia, 'config dev reconnect', { source: 'github' });
    const slow = Readable.from((async function* () {
      yield payload.slice(0, 10);
      await command();
      yield payload.slice(10);
    })(), { objectMode: false });
    const res = await bot.post(hook.url, slow, {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': 'slow',
      'x-hub-signature-256': signBody(hook.secret, payload),
    });
    expect(res.statusCode).toBe(401);
    await bot.runDueJobs();
    expect(dev.sent).toEqual([]);
  });

  it('stops posting a repo once its feed is removed, and keeps the webhook for the others', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    const hook = await bot.followRepo(mia, 'o/r', dev);
    await bot.command(mia, 'config dev remove', { source: 'github', target: 'o/r' });
    expect((await bot.github(hook, 'pull_request', mergedPr('Gone'))).json()).toMatchObject({ stored: 0 });
    await bot.runDueJobs();
    expect(dev.sent).toEqual([]);
    expect(await bot.followRepo(mia, 'o/r', dev)).toEqual(hook);
  });

  it('saves only what a post can show, however long the payload is', async () => {
    const hook = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const huge = mergedPr('x'.repeat(1_000_000));
    huge.pull_request.html_url = `https://github.com/${'y'.repeat(1_000_000)}`;
    huge.pull_request.base.ref = 'z'.repeat(1_000_000);
    huge.pull_request.user.login = 'w'.repeat(1_000_000);
    expect((await bot.github(hook, 'pull_request', huge)).statusCode).toBe(202);
    expect((await bot.github(hook, 'pull_request', mergedPr('Fine'), { delivery: 'd'.repeat(1_000) })).statusCode).toBe(400);
    expect(JSON.stringify(await prisma.feedEvent.findMany()).length).toBeLessThan(10_000);
    await bot.runDueJobs();
    expect(a.channel('dev').sent).toHaveLength(1);
  });

  it('ignores a push with more commits than GitHub ever sends', async () => {
    const hook = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const push = (commits: number) => ({
      ref: 'refs/heads/main',
      repository: { full_name: 'o/r', default_branch: 'main' },
      sender: { login: 'gui' },
      commits: Array.from({ length: commits }, () => ({})),
    });
    expect((await bot.github(hook, 'push', push(2_048))).json()).toMatchObject({ stored: 1 });
    expect((await bot.github(hook, 'push', push(2_049))).json()).toMatchObject({ stored: 0 });
  });

  it('can’t use a secret copied from another server’s row', async () => {
    const hookA = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const hookB = await bot.followRepo(manager(b), 'o/r', b.channel('dev'));
    const row = await prisma.feedConnection.findFirstOrThrow({ where: { guildId: a.id } });
    await prisma.feedConnection.updateMany({ where: { guildId: b.id }, data: { webhook: row.webhook } });
    for (const secret of [hookA.secret, hookB.secret]) {
      expect((await bot.github({ url: hookB.url, secret }, 'pull_request', mergedPr('x'))).statusCode).toBe(401);
    }
  });

  it('still says GitHub needs connecting after an add that was refused', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    await prisma.devFeed.createMany({
      data: Array.from({ length: 25 }, (_, i) => ({ guildId: a.id, source: 'github', key: `o/r${i}`, channelId: dev.id })),
    });
    const add = await bot.command(mia, 'config dev add', { source: 'github', target: 'o/new', channel: dev });
    expect(add.text).toContain('already has 25 feeds');
    expect((await bot.command(mia, 'config dev list')).text).toContain('/config dev reconnect source:GitHub');
    expect(webhookIn(await bot.command(mia, 'config dev add', { source: 'github', target: 'o/r1', channel: dev })).secret).toBeTruthy();
  });

  it('has no shared GitHub address anymore', async () => {
    const res = await bot.github({ url: 'https://lobo.test/webhooks/github', secret: 'github-secret' }, 'pull_request', mergedPr('x'));
    expect(res.statusCode).toBe(404);
  });

  it('keeps secrets out of logs and answers when the database fails', async () => {
    const [mia, dev] = [manager(a), a.channel('dev')];
    const hook = await bot.followRepo(mia, 'o/r', dev);
    const answers: string[] = [];
    for (const table of ['FeedConnection', 'FeedEvent']) {
      await prisma.$executeRawUnsafe(`ALTER TABLE "${table}" RENAME TO "away"`);
      try {
        const res = await bot.github(hook, 'pull_request', mergedPr('x'));
        expect(res.statusCode).toBe(500);
        answers.push(res.body);
        answers.push((await bot.command(mia, 'config dev reconnect', { source: 'github' })).text);
      } finally {
        await prisma.$executeRawUnsafe(`ALTER TABLE "away" RENAME TO "${table}"`);
      }
    }
    const shown = inspect(bot.logs, { depth: null }) + answers[0] + answers[1] + answers[2];
    for (const secret of [hook.secret, address(hook)]) expect(shown).not.toContain(secret);
    expect(answers[0]).not.toMatch(/prisma|FeedConnection/i);
    expect(bot.errors).not.toEqual([]);
    bot.errors.length = 0;
  });

  it('saves the address and secret only encrypted', async () => {
    const hook = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    const saved = JSON.stringify(await prisma.feedConnection.findMany());
    expect(saved).not.toContain(hook.secret);
    expect(saved).not.toContain(address(hook));
  });
});

describe('without the encryption key or the public address', () => {
  it.each(['encryptionKey', 'publicUrl'] as const)('can’t connect GitHub or Jira without %s, and everything else works', async (missing) => {
    const bot = await startBot({ [missing]: undefined });
    const a = bot.server('Alpha');
    await bot.turnOn(a, 'dev');
    const [mia, dev] = [a.member('mia', { permissions: PermissionFlagsBits.ManageGuild }), a.channel('dev')];
    for (const reply of [
      await bot.command(mia, 'config dev add', { source: 'github', target: 'o/r', channel: dev }),
      await bot.command(mia, 'config dev reconnect', { source: 'github' }),
      await bot.command(mia, 'config dev add', { source: 'jira', target: 'APP', channel: dev }),
      await bot.command(mia, 'config dev reconnect', { source: 'jira' }),
    ]) {
      expect(reply.text).toMatch(/isn't available right now/);
      expect(reply.ephemeral).toBe(true);
    }
    expect((await bot.command(mia, 'config dev list')).text).toContain('No feeds yet');
    // Feeds from before still show, without a command that can't work.
    await prisma.devFeed.create({ data: { guildId: a.id, source: 'jira', key: 'APP', channelId: dev.id } });
    const list = (await bot.command(mia, 'config dev list')).text;
    expect(list).toContain('Jira **APP**');
    expect(list).toMatch(/Connecting Jira isn't available right now/);
    expect(list).not.toContain('reconnect');
    expect((await bot.command(a.member('ana'), 'coinflip')).text).toMatch(/heads|tails/i);
    await bot.stop();
  });

  it('refuses deliveries it can no longer check, and says how to fix it', async () => {
    let bot = await startBot();
    let a = bot.server('Alpha');
    await bot.turnOn(a, 'dev');
    const hook = await bot.followRepo(a.member('mia', { permissions: PermissionFlagsBits.ManageGuild }), 'o/r', a.channel('dev'));
    const [saved] = await prisma.feedConnection.findMany();
    await bot.stop();

    for (const encryptionKey of [undefined, Buffer.alloc(32, 'another key')]) {
      bot = await startBot({ encryptionKey });
      a = bot.server('Alpha', saved!.guildId);
      await bot.turnOn(a, 'dev');
      await prisma.feedConnection.create({ data: saved! });
      await prisma.devFeed.create({ data: { guildId: a.id, source: 'github', key: 'o/r', channelId: a.channel('dev').id } });
      const mia = a.member('mia', { permissions: PermissionFlagsBits.ManageGuild });
      expect((await bot.github(hook, 'pull_request', mergedPr('x'))).statusCode).toBe(401);
      const list = (await bot.command(mia, 'config dev list')).text;
      if (!encryptionKey) expect(list).not.toContain('reconnect');
      else {
        expect(list).toContain('/config dev reconnect source:GitHub');
        const add = await bot.command(mia, 'config dev add', { source: 'github', target: 'o/r', channel: a.channel('dev') });
        expect(add.text).toContain('/config dev reconnect source:GitHub');
        const fresh = webhookIn(await bot.command(mia, 'config dev reconnect', { source: 'github' }));
        expect((await bot.github(fresh, 'ping', {})).statusCode).toBe(200);
      }
      await bot.stop();
    }
  });
});

const address = (hook: Webhook): string => hook.url.split('/').at(-1)!;

const mergedPr = (title: string, repo = 'o/r') => ({
  action: 'closed',
  repository: { full_name: repo },
  pull_request: {
    number: 1,
    title,
    html_url: `https://github.com/${repo}/pull/1`,
    user: { login: 'gui' },
    merged: true,
    merged_by: { login: 'ana' },
    base: { ref: 'main' },
  },
});

const ciRun = (conclusion: string, n: number) => ({
  action: 'completed',
  repository: { full_name: 'o/r' },
  workflow_run: { name: 'CI', head_branch: 'main', conclusion, html_url: `https://github.com/o/r/actions/runs/${n}`, run_number: n },
});
