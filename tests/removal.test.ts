import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db.js';
import { buttonIn, signInLink, startBot, type TestBot } from './bot.js';
import { apiError, type FakeServer } from './discord.js';

/** Runs right before each query, transaction and request to Atlassian. */
const step = vi.hoisted(() => ({ before: null as (() => Promise<void>) | null }));
vi.mock('../src/db.js', async (original) => {
  const { prisma } = await original<typeof import('../src/db.js')>();
  const $allOperations = async ({ args, query }: { args: unknown; query: (args: unknown) => Promise<unknown> }) => {
    await step.before?.();
    return query(args);
  };
  const client = prisma.$extends({ query: { $allOperations } });
  const $transaction = async (...args: unknown[]) => {
    await step.before?.();
    return (client.$transaction as (...args: unknown[]) => Promise<unknown>)(...args);
  };
  return { prisma: new Proxy(client, { get: (target, key) => (key === '$transaction' ? $transaction : Reflect.get(target, key)) }) };
});

const DAY = 86_400_000;
const manager = (server: FakeServer) => server.member('mia', { permissions: PermissionFlagsBits.ManageGuild });
/** Someone new each time, because some commands make people wait. */
const ask = async (server: FakeServer, command: string, options = {}) => (await bot.command(manager(server), command, options)).text;
const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);

const mergedPr = {
  action: 'closed',
  repository: { full_name: 'o/r' },
  sender: { login: 'ana' },
  pull_request: { number: 7, title: 'Ship it', html_url: 'https://github.com/o/r/pull/7', merged: true, base: { ref: 'main' }, user: { login: 'ana' } },
};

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
  await bot.connected();
});
afterEach(async () => {
  vi.useRealTimers();
  await bot.stop();
});

/** Connects a server's GitHub and its own Jira site, both the way a manager does. */
async function connectAll(server: FakeServer) {
  const site = bot.atlassian.site(`${server.name}site`);
  site.sprint(`${server.name} sprint`, [{ key: 'APP-1', summary: 'Work' }]);
  const webhook = await bot.followRepo(manager(server), 'o/r', server.channel('dev'));
  await bot.followProject(manager(server), 'APP', server.channel('dev'));
  await bot.connectJira(manager(server), { sites: [site] });
  return webhook;
}
const deliver = async (webhook: Awaited<ReturnType<typeof connectAll>>) => (await bot.github(webhook, 'pull_request', mergedPr)).statusCode;

describe('right after a server removes lobo', () => {
  it('deletes its logins and secrets, and nobody else\'s', async () => {
    const [hookA, hookB] = [await connectAll(a), await connectAll(b)];
    await bot.removedFrom(a);

    expect(await deliver(hookA)).toBe(401);
    expect(await deliver(hookB)).toBe(202);
    expect(await prisma.jiraConnection.findMany({ select: { guildId: true } })).toEqual([{ guildId: b.id }]);
    expect(await prisma.feedConnection.findMany({ where: { guildId: a.id } })).toEqual([]);
    expect(await ask(b, 'sprint')).toContain('Beta sprint');

    await bot.addedTo(a);
    expect(await deliver(hookA)).toBe(401);
    expect(await ask(a, 'config dev list')).toContain("GitHub isn't connected");
    expect(await ask(a, 'config dev list')).toContain('o/r');
    expect(await ask(a, 'sprint')).toContain("Jira isn't connected");
  });

  it('keeps everything during an outage', async () => {
    const hook = await connectAll(a);
    await bot.outage(a);
    bot = await bot.restart();
    await bot.recovers(a);
    expect(await deliver(hook)).toBe(202);
    expect(await ask(a, 'sprint')).toContain('Alpha sprint');
  });
});

describe('noticing a removal', () => {
  /** Whether lobo still has a server's logins. */
  const connected = async (server: FakeServer) =>
    (await prisma.feedConnection.count({ where: { guildId: server.id } })) + (await prisma.jiraConnection.count({ where: { guildId: server.id } })) > 0;

  it('notices at the next start that he was removed while he was off', async () => {
    const [hookA, hookB] = [await connectAll(a), await connectAll(b)];
    bot = await bot.restart(() => bot.leaves(a));
    expect(await deliver(hookA)).toBe(401);
    expect(await deliver(hookB)).toBe(202);
    expect(await connected(a)).toBe(false);
    expect(await connected(b)).toBe(true);
  });

  it("doesn't take an outage at the start for a removal, however long it lasts", async () => {
    const hook = await connectAll(a);
    bot = await bot.restart(() => (a.available = false));
    wait(40 * DAY);
    await bot.hourlyCheck();
    await bot.recovers(a);
    expect(await deliver(hook)).toBe(202);
    expect(await ask(a, 'config dev list')).toContain('o/r');
  });

  it("doesn't take a server that Discord forgot to list for a removal", async () => {
    await connectAll(a);
    bot = await bot.restart(() => {
      bot.leaves(a);
      bot.client.unlisted.set(a.id, a);
    });
    await bot.hourlyCheck();
    expect(await connected(a)).toBe(true);
  });

  it("waits for a clear answer when Discord can't say whether he was removed", async () => {
    await connectAll(a);
    bot = await bot.restart(() => {
      bot.leaves(a);
      bot.client.failLookups = apiError(500);
    });
    expect(await connected(a)).toBe(true);

    bot.client.failLookups = null;
    await bot.hourlyCheck();
    expect(await connected(a)).toBe(false);
  });

  it('notices within the hour when he was removed while reconnecting', async () => {
    await connectAll(a);
    await connectAll(b);
    a.leftUnnoticed = true;
    await bot.hourlyCheck();
    expect(await connected(a)).toBe(false);
    expect(await connected(b)).toBe(true);
  });

  // Waiting for the hourly check could miss it for good: discord.js ignores being added back to a server it still lists.
  it('notices as soon as he is connected again', async () => {
    await connectAll(a);
    await connectAll(b);
    a.leftUnnoticed = true;
    await bot.reconnects();
    expect(await connected(a)).toBe(false);
    expect(await connected(b)).toBe(true);
  });

  it('notices a removal during an outage as soon as he is connected again', async () => {
    await connectAll(a);
    await connectAll(b);
    await bot.outage(a);
    await bot.outage(b);
    a.leftUnnoticed = true;
    await bot.reconnects();
    expect(await connected(a)).toBe(false);
    expect(await connected(b)).toBe(true);
  });

  it('never takes a server in an outage for a removal, whatever Discord answers about it', async () => {
    await connectAll(a);
    await bot.outage(a);
    bot.client.failLookups = apiError(10004);
    await bot.reconnects();
    bot.client.failLookups = null;
    // Now the list of his servers leaves it out as well.
    a.leftUnnoticed = true;
    await bot.hourlyCheck();
    expect(await connected(a)).toBe(true);
  });

  it("doesn't take one incomplete list from Discord for a removal", async () => {
    await connectAll(a);
    a.leftUnnoticed = true;
    bot.client.unlisted.set(a.id, a);
    await bot.hourlyCheck();
    expect(await connected(a)).toBe(true);
  });

  it('ends his access when he was removed and added back while he was off, and keeps the rest', async () => {
    const hook = await connectAll(a);
    bot = await bot.restart(() => {
      wait(60_000);
      bot.joins(a);
    });
    expect(await deliver(hook)).toBe(401);
    expect(await connected(a)).toBe(false);
    expect(await ask(a, 'config dev list')).toContain('o/r');
  });
});

describe('what was still running when a server removed lobo', () => {
  const logins = async (server: FakeServer) =>
    (await prisma.feedConnection.count({ where: { guildId: server.id } })) + (await prisma.jiraConnection.count({ where: { guildId: server.id } }));

  /**
   * Does something again and again, and removes lobo while it runs: before its first query or request, then before its
   * second, and so on. Counted in steps, not in time, so it's the same on a slow computer. Ends with a removal after it's done.
   */
  async function atEveryMoment(prepare: () => Promise<() => Promise<unknown>>) {
    const handle = bot.atlassian.handle.bind(bot.atlassian);
    bot.atlassian.handle = async (...args) => {
      await step.before?.();
      return handle(...args);
    };
    let moment = 0;
    for (let during = true; during; moment++) {
      const start = await prepare();
      let removal: Promise<void> | null = null;
      let steps = 0;
      step.before = async () => {
        if (steps++ < moment) return;
        step.before = null;
        removal = bot.removedFrom(a);
        // Lets the removal get in line first. Inside a transaction it has to wait for the end of that, as it would for real.
        await new Promise((resolve) => setImmediate(resolve));
      };
      await start();
      step.before = null;
      during = removal !== null;
      await (removal ?? bot.removedFrom(a));
      expect(await logins(a), `removed at step ${moment}`).toBe(0);
      expect(await prisma.job.count({ where: { guildId: a.id, type: 'dev.notify' } }), `removed at step ${moment}`).toBe(0);
      wait(1000);
      await bot.addedTo(a);
    }
    bot.atlassian.handle = handle;
    // Otherwise he was never removed while it ran.
    expect(moment).toBeGreaterThan(1);
  }

  it("doesn't save a new webhook secret", async () => {
    const channel = a.channel('dev');
    await atEveryMoment(async () => () => bot.command(manager(a), 'config dev add', { source: 'github', target: 'o/r', channel }));
    await atEveryMoment(async () => () => bot.command(manager(a), 'config dev reconnect', { source: 'github' }));
  });

  it("doesn't show a webhook that won't work", async () => {
    await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    await bot.removedFrom(a);
    // Sent before the removal, handled after it.
    const { text } = await bot.command(manager(a), 'config dev reconnect', { source: 'github' });
    expect(text).toContain("I'm not in that server anymore.");
    expect(await logins(a)).toBe(0);
  });

  it("doesn't save a Jira login, wherever the sign-in was", async () => {
    const site = bot.atlassian.site('alphasite');
    const mia = manager(a);

    const beforeAtlassian = await bot.command(mia, 'config team jira');
    await bot.removedFrom(a);
    await bot.addedTo(a);
    expect((await bot.browse(bot.atlassian.signIn(signInLink(beforeAtlassian), { sites: [site] }))).code).toBeNull();

    const beforeCode = await bot.command(mia, 'config team jira');
    const page = await bot.browse(bot.atlassian.signIn(signInLink(beforeCode), { sites: [site] }));
    await bot.removedFrom(a);
    await bot.addedTo(a);
    expect((await bot.enterCode(mia, beforeCode.answer, page.code!)).text).toContain('no Jira sign-in waiting');

    // He only sees that he joined again, not that he was removed.
    const unnoticed = await bot.command(mia, 'config team jira');
    const { code: oldCode } = await bot.browse(bot.atlassian.signIn(signInLink(unnoticed), { sites: [site] }));
    await bot.outage(a);
    wait(1000);
    bot.joins(a);
    await bot.recovers(a);
    expect((await bot.enterCode(mia, unnoticed.answer, oldCode!)).text).toContain('no Jira sign-in waiting');

    await atEveryMoment(async () => {
      const panel = await bot.command(mia, 'config team jira');
      const { code } = await bot.browse(bot.atlassian.signIn(signInLink(panel), { sites: [site] }));
      return () => bot.enterCode(mia, panel.answer, code!);
    });
  });

  it("doesn't bring a login back when Jira renews it", async () => {
    await atEveryMoment(async () => {
      await connectAll(a);
      wait(2 * 3_600_000);
      return () => ask(a, 'sprint');
    });
  });

  it("doesn't queue a delivery's post", async () => {
    await atEveryMoment(async () => {
      const hook = await connectAll(a);
      return () => bot.github(hook, 'pull_request', { ...mergedPr, number: Date.now() + Math.random() });
    });
  });
});

describe('scheduled posts and reminders after a removal', () => {
  // Monday, 9:00 in New York.
  const START = new Date('2030-01-07T14:00:00Z');
  const HOUR = 3_600_000;
  const admin = (server: FakeServer) => server.member('ada', { permissions: PermissionFlagsBits.Administrator, rank: 90 });
  const run = async (server: FakeServer, command: string, options = {}, member = admin(server)) => {
    const { text } = await bot.command(member, command, options);
    expect(text, command).toMatch(/^✓/);
  };
  const texts = (server: FakeServer) => server.channel('general').sent.map((m) => m.text);
  const at = (ms: number) => new Date(START.getTime() + ms);

  beforeEach(() => vi.setSystemTime(START));

  it('stop, also the ones that go to people directly, and other servers keep theirs', async () => {
    // Also in Beta, so lobo could still send her a message.
    const zoe = a.member('zoe');
    const ben = b.member('ben');
    b.member(zoe.user);
    for (const [server, person] of [[a, zoe], [b, ben]] as const) {
      await run(server, 'remind set', { when: '1h', about: `tea in ${server.name}` });
      await run(server, 'remind set', { when: '1h', about: `cake in ${server.name}`, dm: true }, person);
      await run(server, 'standup config', { channel: server.channel('general'), time: '10am' });
      await run(server, 'config team digest', { channel: server.channel('general'), day: 1, time: '11am' });
      await run(server, 'config team deadlines', { channel: server.channel('general') });
      await run(server, 'deadline add', { title: `Demo ${server.name}`, date: '2030-01-09' });
      await run(server, 'meeting create', { title: `Sync ${server.name}`, date: '2030-01-07', time: '3pm', weekly: true });
    }
    const before = texts(a);
    await bot.removedFrom(a);
    for (const hours of [1, 2, 6, 24, 48, 72]) await bot.runDueJobs(at(hours * HOUR));
    bot = await bot.restart();
    for (const hours of [73, 200]) await bot.runDueJobs(at(hours * HOUR));

    expect(texts(a)).toEqual(before);
    expect(zoe.user.dms).toEqual([]);
    expect(ben.user.dms.map((m) => m.content)).toEqual([expect.stringContaining('cake in Beta')]);
    const others = texts(b).join('\n');
    for (const part of ['tea in Beta', 'Standup · 2030-01-07', 'Weekly digest', 'Demo Beta', 'Sync Beta** starts']) expect(others).toContain(part);
  });

  it("don't count toward someone's limit in other servers", async () => {
    const zoe = a.member('zoe');
    const inBeta = b.member(zoe.user);
    // Only a bot started now takes the wait between commands from the test's clock.
    bot = await bot.restart();
    for (let i = 0; i < 25; i++) {
      await run(a, 'remind set', { when: '30d', about: `tea ${i}` }, zoe);
      wait(60_000);
    }
    expect((await bot.command(inBeta, 'remind set', { when: '1h', about: 'cake' })).text).toContain('You have 25 reminders');
    wait(60_000);
    await bot.removedFrom(a);
    await run(b, 'remind set', { when: '1h', about: 'cake' }, inBeta);
  });

  it('wait while Discord leaves the server out, and then still come', async () => {
    await run(a, 'remind set', { when: '1h', about: 'tea' });
    bot = await bot.restart(() => {
      bot.leaves(a);
      bot.client.unlisted.set(a.id, a);
    });
    await bot.runDueJobs(at(2 * HOUR));
    expect(texts(a)).toEqual([]);
    bot.client.guilds.cache.set(a.id, a);
    await bot.recovers(a);
    await bot.runDueJobs(at(3 * HOUR));
    expect(texts(a)).toEqual([expect.stringContaining('tea')]);
  });

  it('carry on when he is back before they are due', async () => {
    await run(a, 'remind set', { when: '3d', about: 'tea' });
    await bot.removedFrom(a);
    wait(DAY);
    await bot.addedTo(a);
    await bot.runDueJobs(at(3 * DAY));
    expect(texts(a).at(-1)).toContain('tea');
  });

  it('still end bans, roles and giveaways that ran out meanwhile', async () => {
    const [bo, cy, dee] = [a.member('bo'), a.member('cy'), a.member('dee')];
    await run(a, 'ban', { user: bo, duration: '1h' });
    await run(a, 'temprole', { user: cy, role: a.role('Guest'), duration: '1h' });
    await run(a, 'giveaway start', { prize: 'A hat', duration: '1h' });
    const post = a.channel('general').sent.at(-1)!;
    await bot.click(dee, post.buttons[0]!);
    await bot.removedFrom(a);
    wait(10 * DAY);
    await bot.runDueJobs();
    expect([a.banned.has(bo.id), cy.roleNames]).toEqual([true, ['Guest']]);

    await bot.addedTo(a);
    await bot.runDueJobs();
    expect([a.banned.has(bo.id), cy.roleNames]).toEqual([false, []]);
    expect(texts(a).at(-1)).toContain(`Congrats <@${dee.id}>`);
  });

  it('end a role later when lobo comes back below it', async () => {
    const [cy, dee] = [a.member('cy'), a.member('dee')];
    await run(a, 'temprole', { user: cy, role: a.role('Guest'), duration: '1h' });
    await run(a, 'temprole', { user: dee, role: a.role('Visitor'), duration: '11d' }, a.member('ada', { permissions: PermissionFlagsBits.Administrator, rank: 90 }));
    await bot.removedFrom(a);
    wait(10 * DAY);
    a.loboRank = 1;
    await bot.addedTo(a);
    await bot.runDueJobs();
    await bot.runDueJobs(at(11 * DAY));
    expect([cy.roleNames, dee.roleNames]).toEqual([['Guest'], ['Visitor']]);

    // Someone drags his role back up.
    a.loboRank = 100;
    await bot.runDueJobs(at(11 * DAY + HOUR));
    expect([cy.roleNames, dee.roleNames]).toEqual([[], []]);
  });

  it("don't end a role early that someone gave again in the meantime", async () => {
    const [cy, guest] = [a.member('cy'), a.role('Guest')];
    await run(a, 'temprole', { user: cy, role: guest, duration: '1h' });
    await bot.removedFrom(a);
    wait(DAY);
    a.loboRank = 1;
    await bot.addedTo(a);
    await bot.runDueJobs();

    a.loboRank = 100;
    await run(a, 'temprole', { user: cy, role: guest, duration: '2d' });
    await bot.runDueJobs(at(DAY + 2 * HOUR));
    expect(cy.roleNames).toEqual(['Guest']);
    await bot.runDueJobs(at(3 * DAY + HOUR));
    expect(cy.roleNames).toEqual([]);
  });

  it('stop even when the removal comes while lobo is busy with another server', async () => {
    const zoe = a.member('zoe');
    b.member(zoe.user);
    await run(b, 'remind set', { when: '1h', about: 'tea' });
    await run(a, 'remind set', { when: '61m', about: 'cake', dm: true }, zoe);
    const channel = b.channel('general');
    const send = channel.send.bind(channel);
    channel.send = async (payload) => {
      await bot.removedFrom(a);
      return send(payload);
    };
    await bot.runDueJobs(at(2 * HOUR));
    expect(texts(b).at(-1)).toContain('tea');
    expect(zoe.user.dms).toEqual([]);
  });

  it("skip what is out of date, and pick up again from the next one", async () => {
    const gen = a.channel('general');
    const ana = a.member('ana');
    await run(a, 'remind set', { when: '1h', about: 'tea' }, ana);
    await run(a, 'standup config', { channel: gen, time: '10am' });
    await run(a, 'config team digest', { channel: gen, day: 1, time: '11am' });
    await run(a, 'config team deadlines', { channel: gen });
    await run(a, 'deadline add', { title: 'Demo', date: '2030-01-09' });
    await run(a, 'meeting create', { title: 'Sync', date: '2030-01-07', time: '3pm', weekly: true });
    await run(a, 'standup open');
    const standup = gen.sent.at(-1)!;
    await bot.removedFrom(a);

    // Thursday the week after, 13:00.
    wait(10 * DAY + 4 * HOUR);
    await bot.addedTo(a);
    const count = texts(a).length;
    await bot.runDueJobs();
    await bot.runDueJobs();
    const news = texts(a).slice(count);
    expect(news).toHaveLength(1);
    expect(news[0]).toContain('Sync');
    // Monday the 21st, 15:00 in New York.
    expect(news[0]).toContain(`<t:${Date.parse('2030-01-21T20:00:00Z') / 1000}:F>`);
    // What /remind list shows. The command itself makes ana wait first.
    expect(await prisma.reminder.count({ where: { userId: ana.id } })).toBe(0);
    expect((await bot.click(ana, buttonIn(standup, 'Post standup'))).text).toContain('already closed');

    for (const time of ['2030-01-18T15:00:00Z', '2030-01-21T16:00:00Z', '2030-01-21T20:00:00Z']) await bot.runDueJobs(new Date(time));
    const later = texts(a).slice(count + 1);
    const having = (part: string) => later.filter((text) => text.includes(part)).length;
    expect([having('Standup · 2030-01-18'), having('Weekly digest'), having('Going (0)')]).toEqual([1, 1, 1]);
  });
});
