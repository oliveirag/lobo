import { fileURLToPath } from 'node:url';
import { PermissionFlagsBits, RESTJSONErrorCodes } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearGuildConfigCache } from '../src/core/guildConfig.js';
import { buildRegistry, loadModules } from '../src/core/loader.js';
import { prisma } from '../src/db.js';
import type { FakeJiraSite } from './atlassian.js';
import { buttonIn, startBot, type TestBot } from './bot.js';
import { apiError, type FakeChannel, type FakeMember, type FakeServer } from './discord.js';

/** Runs right before each query. */
const step = vi.hoisted(() => ({ before: null as (() => Promise<void>) | null }));
vi.mock('../src/db.js', async (original) => {
  const { prisma } = await original<typeof import('../src/db.js')>();
  const $allOperations = async ({ args, query }: { args: unknown; query: (args: unknown) => Promise<unknown> }) => {
    await step.before?.();
    return query(args);
  };
  return { prisma: prisma.$extends({ query: { $allOperations } }) };
});

const manager = (server: FakeServer) => server.member('mia', { permissions: PermissionFlagsBits.ManageGuild });

describe('modules that start off', () => {
  let bot: TestBot;
  let a: FakeServer;
  let b: FakeServer;

  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    b = bot.server('Beta');
  });
  afterEach(() => bot.stop());

  it('starts a new server with only Team tools and feeds off', async () => {
    const view = (await bot.command(manager(a), 'config view')).text;
    expect([...view.matchAll(/○ \*\*(\w+)\*\*/g)].map((m) => m[1])).toEqual(['dev', 'team']);
    expect([...view.matchAll(/● \*\*(\w+)\*\*/g)].map((m) => m[1])).toEqual([
      'ai', 'automod', 'core', 'fun', 'logs', 'mod', 'roles', 'suggestions', 'utils', 'welcome',
    ]);

    const help = (await bot.command(a.member('ana'), 'help')).text;
    expect(help).toContain('/coinflip');
    expect(help).not.toContain('/standup');
  });

  it('says how to turn Team tools on, and doing that works in that server only', async () => {
    const off = await bot.command(a.member('ana'), 'team list');
    expect(off.ephemeral).toBe(true);
    expect(off.text).toContain('off in this server');
    expect(off.text).toContain('Manage Server');
    expect(off.text).toContain('Team tools');
    expect(off.text).toContain('/setup');

    await bot.command(manager(a), 'config modules enable', { module: 'team' });
    expect((await bot.command(a.member('al'), 'team list')).text).toContain('Nobody yet.');
    expect((await bot.command(b.member('ben'), 'team list')).text).toContain('off in this server');
  });

  it.each(['team', 'deadline', 'meeting', 'standup', 'sprint', 'progress'])('keeps /%s, which says Team tools are off', async (name) => {
    const path = { team: 'team list', deadline: 'deadline list', meeting: 'meeting list', standup: 'standup off' }[name] ?? name;
    expect((await bot.command(manager(a), path)).text).toMatch(/Team tools.* off in this server.*\/setup/);
  });

  it('says the same for settings of a module that is off', async () => {
    const team = await bot.command(manager(a), 'config team show');
    expect(team.text).toMatch(/Team tools.* off in this server.*\/setup/);
    const feeds = await bot.command(manager(a), 'config dev list');
    expect(feeds.text).toMatch(/GitHub and Jira posts.* off in this server.*\/setup/);
  });

  it('never mentions Senior Design', async () => {
    const modules = await loadModules(fileURLToPath(new URL('../src/modules', import.meta.url)), null);
    const shown = [...buildRegistry(modules).commands.values()].map(({ command }) => JSON.stringify(command.data.toJSON()));
    shown.push((await bot.command(manager(a), 'config view')).text);
    await bot.turnOn(a, 'team');
    for (const path of ['config view', 'config team show', 'help', 'team list', 'progress']) {
      shown.push((await bot.command(manager(a), path)).text);
    }
    expect(shown.filter((text) => /senior design|\bsd\b/i.test(text))).toEqual([]);
  });

  it('remembers what a server chose after a restart', async () => {
    await bot.command(manager(a), 'config modules enable', { module: 'team' });
    await bot.command(manager(a), 'config modules disable', { module: 'fun' });
    await bot.command(manager(b), 'config modules enable', { module: 'team' });
    await bot.command(manager(b), 'config modules disable', { module: 'team' });
    clearGuildConfigCache();

    expect((await bot.command(a.member('ana'), 'team list')).text).toContain('Nobody yet.');
    expect((await bot.command(a.member('al'), 'coinflip')).text).toContain('off in this server');
    expect((await bot.command(b.member('ben'), 'team list')).text).toContain('off in this server');
    expect((await bot.command(b.member('bo'), 'coinflip')).text).toMatch(/heads|tails/i);
  });

  it('posts feeds only while the server has them on', async () => {
    const [devA, devB] = [a.channel('dev'), b.channel('dev')];
    for (const server of [a, b]) await bot.turnOn(server, 'dev');
    const hooks = [await bot.followRepo(manager(a), 'o/r', devA), await bot.followRepo(manager(b), 'o/r', devB)];
    await bot.command(manager(b), 'config modules disable', { module: 'dev' });

    const release = {
      action: 'published',
      repository: { full_name: 'o/r' },
      release: { tag_name: 'v1', name: 'First', prerelease: false, html_url: 'https://github.com/o/r/releases/v1', author: { login: 'gui' } },
      sender: { login: 'gui' },
    };
    for (const hook of hooks) expect((await bot.github(hook, 'release', release)).statusCode).toBe(202);
    await bot.runDueJobs();
    expect(devA.sent).toHaveLength(1);
    expect(devB.sent).toEqual([]);
  });
});

// Ids and job types here are written out on purpose: they are what is already saved in Discord and the database.
describe('messages and jobs from when Team tools were called sd', () => {
  const START = new Date('2030-01-04T15:00:00Z');
  const MINUTE = 60_000;
  let bot: TestBot;
  let a: FakeServer;
  let b: FakeServer;

  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    b = bot.server('Beta');
    for (const server of [a, b]) await bot.turnOn(server, 'team');
  });
  afterEach(() => bot.stop());

  const general = (server: FakeServer) => server.channel('general');
  const oldJob = (type: string, runAt: Date, payload: unknown) =>
    prisma.job.create({ data: { type, runAt, payload: JSON.stringify(payload), guildId: a.id } });

  async function oldStandup() {
    const message = await general(a).send({ content: 'Standup' });
    const standup = await prisma.sdStandup.create({
      data: { guildId: a.id, channelId: general(a).id, messageId: message.id, day: '2030-01-04', closesAt: START },
    });
    return { message, standup };
  }

  async function oldMeeting(weekly = false) {
    const message = await general(a).send({ content: 'Sync' });
    const meeting = await prisma.sdMeeting.create({
      data: {
        guildId: a.id, channelId: general(a).id, messageId: message.id, title: 'Sync',
        startsAt: START, durationMin: 30, weekly, createdBy: 'mia',
      },
    });
    return { message, meeting };
  }

  it('opens and saves a standup form from an old button', async () => {
    const { message, standup } = await oldStandup();
    const ana = a.member('ana');

    const opened = await bot.click(ana, { customId: `sd:standup:${standup.id}`, label: 'Post standup', message });
    expect(opened.modal?.custom_id).toBe(`sd:standup-modal:${standup.id}`);

    const form = { customId: `sd:standup-modal:${standup.id}`, message };
    const answers = { yesterday: 'Plan', today: 'Build', blockers: '' };
    expect((await bot.submit(ana, form, answers)).text).toContain("You're in today's standup");
    expect(message.text).toContain(`**In (1)** <@${ana.id}>`);
    expect((await bot.submit(b.member('ben'), form, answers)).text).toContain("doesn't exist anymore");
  });

  it('counts an answer from an old meeting button', async () => {
    const { message, meeting } = await oldMeeting();
    const ana = a.member('ana');
    const going = { customId: `sd:rsvp:${meeting.id}:yes`, label: 'Going', message };
    await bot.click(ana, going);
    expect(message.text).toContain(`Going (1)\n<@${ana.id}>`);
    expect((await bot.click(b.member('ben'), going)).text).toContain("doesn't exist anymore");
    expect(message.text).toContain('Going (1)');
  });

  it('opens a scheduled standup', async () => {
    await prisma.sdSettings.create({ data: { guildId: a.id, standupChannelId: general(a).id, standupVersion: 3 } });
    await oldJob('sd.standup.open', START, { version: 3 });
    await bot.runDueJobs(START);
    expect(general(a).sent.map((m) => m.text)).toEqual([expect.stringContaining('Standup · 2030-01-04')]);
    expect(general(b).sent).toEqual([]);
  });

  it('closes a standup', async () => {
    const { message, standup } = await oldStandup();
    await oldJob('sd.standup.close', START, { standupId: standup.id });
    await bot.runDueJobs(START);
    expect(general(a).sent.at(-1)!.text).toContain('Standup summary · 2030-01-04');
    expect(message.text).toContain('Closed.');
  });

  it('reminds people of a meeting', async () => {
    const { meeting } = await oldMeeting();
    const at = new Date(START.getTime() - 10 * MINUTE);
    await oldJob('sd.meeting.remind', at, { meetingId: meeting.id, minutes: 10, startsAt: '2030-01-04T15:00:00.000Z' });
    await bot.runDueJobs(at);
    expect(general(a).sent.at(-1)!.text).toContain('**Sync** starts');
  });

  it("posts next week's copy of a weekly meeting", async () => {
    const { meeting } = await oldMeeting(true);
    await oldJob('sd.meeting.next', START, { meetingId: meeting.id });
    await bot.runDueJobs(START);
    expect(general(a).sent).toHaveLength(2);
    expect(general(a).sent.at(-1)!.text).toContain('<t:1894374000:F>');
    expect(a.scheduledEvents.cache.map((e) => e.name)).toEqual(['Sync']);
  });

  it('reminds people of a deadline', async () => {
    await prisma.sdSettings.create({ data: { guildId: a.id, deadlineChannelId: general(a).id } });
    const deadline = await prisma.sdDeadline.create({ data: { guildId: a.id, title: 'Demo', dueAt: START, createdBy: 'mia' } });
    const at = new Date(START.getTime() - 24 * 60 * MINUTE);
    await oldJob('sd.deadline.remind', at, { deadlineId: deadline.id, days: 1, dueAt: '2030-01-04T15:00:00.000Z' });
    await bot.runDueJobs(at);
    expect(general(a).sent[0]!.text).toContain('Demo');
  });

  it('posts the weekly digest', async () => {
    await prisma.sdSettings.create({ data: { guildId: a.id, digestChannelId: general(a).id, digestVersion: 2 } });
    await oldJob('sd.digest', START, { version: 2 });
    await bot.runDueJobs(START);
    expect(general(a).sent).toHaveLength(1);
  });
});

describe('Team tools turned off for a while', () => {
  let bot: TestBot;
  let a: FakeServer;
  let b: FakeServer;

  beforeEach(async () => {
    // Monday, 10:00 in New York.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2030-01-07T15:00:00Z') });
    bot = await startBot();
    a = bot.server('Alpha');
    b = bot.server('Beta');
    for (const server of [a, b]) await bot.turnOn(server, 'team');
  });
  afterEach(async () => {
    vi.useRealTimers();
    await bot.stop();
  });

  /** Someone new each time, because some commands make people wait. */
  const run = async (server: FakeServer, command: string, options = {}) => (await bot.command(manager(server), command, options)).text;
  const turn = (server: FakeServer, on: boolean) => run(server, `config modules ${on ? 'enable' : 'disable'}`, { module: 'team' });
  const texts = (server: FakeServer, channel = 'general') => server.channel(channel).sent.map((m) => m.text);
  /** The days of the meetings posted so far, counted from January 1. They all start at 15:00 in New York. */
  const posted = (server: FakeServer, channel?: string) =>
    texts(server, channel).flatMap((text) => {
      const [, seconds] = /<t:(\d+):F>/.exec(text) ?? [];
      // Rounded, because the clocks change in March.
      return seconds ? [Math.round((Number(seconds) * 1000 - Date.parse('2029-12-31T20:00:00Z')) / 86_400_000)] : [];
    });
  const events = (server: FakeServer) => server.scheduledEvents.cache.size;
  /** Moves the clock to a day counted from January 1, 15:00 in New York unless told otherwise, and runs what's due. */
  const goTo = async (day: number, utc = '20:00') => {
    vi.setSystemTime(Date.parse(`2029-12-31T${utc}:00Z`) + day * 86_400_000);
    await bot.runDueJobs();
  };
  /** A weekly meeting on Tuesdays, first on the 8th. */
  const weekly = (server: FakeServer) => run(server, 'meeting create', { title: 'Sync', date: '2030-01-08', time: '3pm', weekly: true });

  /** Next week's copy is saved, but Discord is down and lobo can't post it. */
  const failToPost = async () => {
    await goTo(8, '19:55'); // Past the reminders, which would fail too.
    a.channel('general').failWith = new Error('Discord is down');
    await goTo(8);
    expect(bot.errors.splice(0)).toHaveLength(1);
    a.channel('general').failWith = null;
  };
  /** Makes jobs that failed or were cut off due again. The scheduler does that itself, but here a job only gets one try. */
  const retry = () => prisma.job.updateMany({ where: { status: { in: ['failed', 'running'] } }, data: { status: 'pending' } });
  /** Back to the first Monday, with an empty database. */
  const startOver = async () => {
    await bot.stop();
    vi.setSystemTime(new Date('2030-01-07T15:00:00Z'));
    bot = await startBot();
    a = bot.server('Alpha');
    await bot.turnOn(a, 'team');
  };

  it('keeps a weekly meeting quiet, then goes on with its next date', async () => {
    for (const server of [a, b]) await weekly(server);
    await turn(a, false);
    for (const day of [8, 15, 22]) await goTo(day);
    expect([posted(a), events(a)]).toEqual([[8], 1]);
    expect([posted(b), events(b)]).toEqual([[8, 15, 22, 29], 4]);

    await goTo(24);
    await turn(a, true);
    await bot.runDueJobs();
    expect([posted(a), events(a)]).toEqual([[8, 29], 2]);

    await goTo(29);
    expect([posted(a), events(a)]).toEqual([[8, 29, 36], 3]);
    expect([posted(b), events(b)]).toEqual([[8, 15, 22, 29, 36], 5]);
  });

  it('posts nothing twice when Team tools goes off and on again in the same week', async () => {
    await weekly(a);
    // Before the meeting, right after next week's copy, and before that copy starts.
    for (const day of [7, 8, 9]) {
      await goTo(day);
      for (const on of [false, true, false, true]) await turn(a, on);
      await bot.runDueJobs();
    }
    expect([posted(a), events(a)]).toEqual([[8, 15], 2]);
  });

  it('goes on after Team tools is turned on in /setup, or turned off again right away', async () => {
    await weekly(a);
    await turn(a, false);
    await goTo(8);
    await turn(a, true);
    await turn(a, false);
    await goTo(9);
    expect(posted(a)).toEqual([8]);

    const { answer } = await bot.command(manager(a), 'setup');
    const ticked = answer.menu!.options.filter((o) => o.default).map((o) => o.value);
    await bot.choose(manager(a), answer.menu!, ...ticked, 'team');
    await bot.runDueJobs();
    expect([posted(a), events(a)]).toEqual([[8, 15], 2]);
  });

  it('goes on no matter when Team tools is turned on while the meeting starts', async () => {
    await weekly(a);
    const days = [8];
    for (let query = 1; ; query++) {
      await turn(a, false);
      let left = query;
      step.before = async () => {
        if (--left > 0) return;
        step.before = null;
        await turn(a, true);
      };
      await goTo(days.at(-1)!);
      const finished = step.before !== null;
      step.before = null;
      if (finished) break;
      await bot.runDueJobs();
      days.push(days.at(-1)! + 7);
      expect([query, posted(a), events(a)]).toEqual([query, days, days.length]);
    }
    // Enough to have been there for each part of it.
    expect(days.length).toBeGreaterThan(8);
  });

  it('waits when lobo is added back with Team tools off', async () => {
    await weekly(a);
    await run(a, 'standup config', { channel: a.channel('general'), time: '10am' });
    await run(a, 'standup open');
    await turn(a, false);
    await bot.removedFrom(a);
    await goTo(16);
    const before = texts(a);
    await bot.addedTo(a);
    // Except the hello he says when he's added.
    const hello = texts(a).length - before.length;
    for (const day of [16, 22]) await goTo(day);
    expect([texts(a).length, events(a)]).toEqual([before.length + hello, 1]);

    await turn(a, true);
    await bot.runDueJobs();
    expect([posted(a), events(a)]).toEqual([[8, 29], 2]);
  });

  it('never brings back a cancelled meeting', async () => {
    const cancel = async (text: string) => run(a, 'meeting cancel', { id: Number(/Meeting #(\d+)/.exec(text)![1]) });
    await weekly(a);
    await cancel(texts(a).at(-1)!);
    await turn(a, false);
    await goTo(8);
    await turn(a, true);
    await goTo(9);
    expect([texts(a).length, events(a)]).toEqual([1, 0]);

    // Cancelled once Team tools is back on, before lobo went on with it.
    await run(a, 'meeting create', { title: 'Retro', date: '2030-01-10', time: '3pm', weekly: true });
    const retro = texts(a).at(-1)!;
    await turn(a, false);
    await goTo(10);
    await turn(a, true);
    await cancel(retro);
    await goTo(11);
    await goTo(17);
    expect([texts(a).length, events(a)]).toEqual([2, 0]);
  });

  it.each([
    ['and he tries again right away', false, [9, 16]],
    ['and Team tools is turned off until after its date', true, [9, 16]],
    ['and he is offline until after its date', false, [16]],
  ])("ends a series when next week's copy is cancelled before lobo could post it, %s", async (_when, off, days) => {
    await weekly(a);
    await failToPost();
    // The list leaves out what started already.
    await goTo(8, '20:01');
    const [, id] = /#(\d+)/.exec(await run(a, 'meeting list'))!;
    await run(a, 'meeting cancel', { id: Number(id) });

    await retry();
    if (off) await turn(a, false);
    for (const day of days) await goTo(day);
    if (off) await turn(a, true);
    for (const day of [17, 22]) await goTo(day);
    expect([posted(a), events(a)]).toEqual([[8], 1]);
  });

  it('goes on when only a duplicate made by mistake is cancelled', async () => {
    await weekly(a);
    await run(a, 'meeting create', { title: 'Sync', date: '2030-01-15', time: '3pm', weekly: true });
    const [, id] = /Meeting #(\d+)/.exec(texts(a).at(-1)!)!;
    await turn(a, false);
    await goTo(8);
    await goTo(9);
    await turn(a, true);
    await run(a, 'meeting cancel', { id: Number(id) });
    await goTo(9);
    await goTo(15);
    // The duplicate's cancelled post is still there.
    expect(posted(a)).toEqual([8, 15, 15, 22]);
  });

  it("goes on when someone else cancels their own meeting with the same name", async () => {
    await weekly(a);
    // Right when it starts, before lobo went on with it.
    vi.setSystemTime(new Date('2030-01-08T20:00:00Z'));
    const [ana, options] = [a.member('ana'), { title: 'Sync', date: '2030-01-15', time: '3pm', weekly: true }];
    await bot.command(ana, 'meeting create', options);
    const [, id] = /Meeting #(\d+)/.exec(texts(a).at(-1)!)!;
    expect((await bot.command(ana, 'meeting cancel', { id: Number(id) })).text).toContain('is cancelled');
    for (const day of [8, 15]) await goTo(day);
    // Ana's cancelled post is still there.
    expect(posted(a)).toEqual([8, 15, 15, 22]);
  });

  describe('while another meeting has the same name and time', () => {
    const create = async (member: FakeMember, date: string, options = {}) =>
      (await bot.command(member, 'meeting create', { title: 'Sync', date, time: '3pm', ...options })).text;

    it.each([
      ['a one-off', false, [15]],
      ['a weekly one', true, [15, 22, 29]],
    ])('goes on next to %s in another channel from someone else', async (_what, repeats, others) => {
      for (const server of [a, b]) await weekly(server);
      await create(a.member('ana'), '2030-01-15', { weekly: repeats, channel: a.channel('design') });
      for (const day of [8, 15, 22]) await goTo(day);
      expect([posted(a), posted(a, 'design')]).toEqual([[8, 15, 22, 29], others]);
      expect(events(a)).toBe(4 + others.length);
      expect([posted(b), events(b)]).toEqual([[8, 15, 22, 29], 4]);
    });

    it.each([
      ['a weekly one from the same date', '2030-01-08', true, [8, 8, 15, 15, 22, 22, 29, 29]],
      ['a weekly one from the next date', '2030-01-15', true, [8, 15, 15, 22, 22, 29, 29]],
      ['a one-off on the next date', '2030-01-15', false, [8, 15, 15, 22, 29]],
    ])('goes on next to %s in the same channel from the same person', async (_what, date, repeats, days) => {
      const ana = a.member('ana');
      await create(ana, '2030-01-08', { weekly: true });
      await create(ana, date, { weekly: repeats });
      for (const day of [8, 15, 22]) await goTo(day);
      expect([posted(a).sort((x, y) => x - y), events(a)]).toEqual([days, days.length]);
    });

    it('goes on next to one that was off or out of the server at the same time', async () => {
      const ana = a.member('ana');
      for (let i = 0; i < 2; i++) await create(ana, '2030-01-08', { weekly: true });
      await turn(a, false);
      await goTo(8);
      await goTo(16);
      await turn(a, true);
      await goTo(16);
      expect(posted(a)).toEqual([8, 8, 22, 22]);

      await bot.removedFrom(a);
      await goTo(30);
      await bot.addedTo(a);
      await goTo(30);
      await goTo(36);
      expect([posted(a), events(a)]).toEqual([[8, 8, 22, 22, 36, 36, 43, 43], 8]);
    });

    const cancelNewest = (member: FakeMember) =>
      bot.command(member, 'meeting cancel', { id: Number(/Meeting #(\d+)/.exec(texts(a).at(-1)!)![1]) });

    it.each([
      ['before lobo went on', false],
      ['while lobo tries to post again', true],
    ])('never takes a meeting that someone creates by hand for its own, %s', async (_when, fails) => {
      for (const cancelled of [false, true]) {
        await startOver();
        const ana = a.member('ana');
        await create(ana, '2030-01-08', { weekly: true });
        if (fails) await failToPost();
        else vi.setSystemTime(new Date('2030-01-08T20:00:00Z'));
        await create(ana, '2030-01-15', { weekly: true });
        if (cancelled) await cancelNewest(ana);
        await retry();
        await goTo(8, '20:01');
        await goTo(15);
        // A cancelled post is still there.
        expect([cancelled, posted(a)]).toEqual([cancelled, cancelled ? [8, 15, 15, 22] : [8, 15, 15, 22, 22]]);
      }
    });

    it('ends only the one whose next copy is cancelled', async () => {
      const ana = a.member('ana');
      for (let i = 0; i < 2; i++) await create(ana, '2030-01-08', { weekly: true });
      await goTo(8);
      await cancelNewest(ana);
      for (const day of [15, 22]) await goTo(day);
      expect([posted(a), events(a)]).toEqual([[8, 8, 15, 15, 22, 29], 5]);
    });
  });

  it.each([
    ['on', false],
    ['off', true],
  ])("makes and posts next week's copy once with Team tools %s, no matter where lobo stops", async (_what, off) => {
    let stops = 0;
    for (let query = 1; ; query++) {
      await startOver();
      await weekly(a);
      if (off) await turn(a, false);
      await goTo(8, '19:55');

      let left = query;
      step.before = async () => {
        if (--left <= 0) throw new Error('lobo stopped');
      };
      await goTo(8).catch(() => {});
      const stopped = left <= 0;
      step.before = null;
      bot.errors.splice(0);
      if (!stopped) break;
      stops++;
      // Discord took the post, but lobo stopped before he saved that. He can't tell, so he posts it again.
      const unsaved = posted(a).length > 1 && !(await prisma.sdMeeting.count({ where: { startsAt: { gt: new Date() }, messageId: { not: null } } }));

      await retry();
      await goTo(8, '20:01');
      if (off) await turn(a, true);
      await goTo(8, '20:02');
      expect([query, posted(a)]).toEqual([query, unsaved ? [8, 15, 15] : [8, 15]]);
      expect((await run(a, 'meeting list')).match(/#\d+/g)).toHaveLength(1);
      await goTo(15);
      expect([query, posted(a).slice(-2)]).toEqual([query, [15, 22]]);
    }
    // Enough to have been there for each part of it.
    expect(stops).toBeGreaterThan(8);
  });

  it.each([
    ['is added back before its date', false, 9, [8, 15, 22]],
    ['is added back after its date', false, 16, [8, 22, 29]],
    ['is added back after a cleanup, with Team tools off', true, 17, [8, 22, 29]],
  ])("goes on once when lobo couldn't post next week's copy and %s", async (_when, off, back, days) => {
    await weekly(a);
    await failToPost();
    await retry();
    if (off) {
      await turn(a, false);
      await goTo(8, '20:01');
    }
    await bot.removedFrom(a);
    await goTo(back);
    await bot.hourlyCheck();
    await bot.addedTo(a);
    await goTo(back);
    if (off) await turn(a, true);
    await goTo(back);
    await goTo(days[1]!);
    expect([posted(a), events(a)]).toEqual([days, 3]);
  });

  it('closes a standup without its summary', async () => {
    for (const server of [a, b]) {
      await run(server, 'standup config', { channel: server.channel('general'), time: '9am' });
      await run(server, 'standup open');
    }
    const post = a.channel('general').sent[0]!;
    const { text } = post;
    await turn(a, false);
    await goTo(8, '13:00');
    expect(texts(a).filter((text) => text.includes('Standup summary'))).toEqual([]);
    expect(texts(b).filter((text) => text.includes('Standup summary · 2030-01-07'))).toHaveLength(1);

    await turn(a, true);
    await bot.runDueJobs();
    expect(post.text).toBe(text);
    expect((await bot.click(a.member('ana'), buttonIn(post, 'Post standup'))).text).toContain('already closed');
    expect(texts(a).filter((text) => text.includes('Standup summary'))).toEqual([]);
  });
});

describe('/meeting create without a Discord event', () => {
  let bot: TestBot;
  beforeEach(async () => {
    bot = await startBot();
  });
  afterEach(() => bot.stop());

  it('says which permission to check, and still posts the meeting', async () => {
    const [a, b] = [bot.server('Alpha'), bot.server('Beta')];
    a.eventError = apiError(RESTJSONErrorCodes.MissingPermissions);
    const create = async (server: FakeServer) => {
      await bot.turnOn(server, 'team');
      return (await bot.command(manager(server), 'meeting create', { title: 'Sync', date: '2099-01-08', time: '3pm' })).text;
    };
    const text = await create(a);
    expect(text).toContain('**Sync** is on for');
    expect(text).toContain('No Discord event. Check that I have Create Events.');
    expect(a.channel('general').sent).toHaveLength(1);
    expect(await create(b)).not.toContain('Discord event');
    expect(b.scheduledEvents.cache.size).toBe(1);
  });
});

describe('/meeting create where the person may not be able to write', () => {
  let bot: TestBot;
  let a: FakeServer;
  let b: FakeServer;

  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    b = bot.server('Beta');
    for (const server of [a, b]) await bot.turnOn(server, 'team');
  });
  afterEach(() => bot.stop());

  const create = (member: FakeMember, options = {}, channel?: FakeChannel) =>
    bot.command(member, 'meeting create', { title: 'Sync', date: '2099-01-08', time: '3pm', ...options }, channel);
  const nothingHappened = async () => {
    expect([a, b].flatMap((s) => [...s.channels.cache.values()]).flatMap((c) => c.sent)).toEqual([]);
    expect([a, b].map((s) => s.scheduledEvents.cache.size)).toEqual([0, 0]);
    expect([await prisma.sdMeeting.count(), await prisma.job.count()]).toEqual([0, 0]);
  };

  type Reply = Awaited<ReturnType<typeof create>>;
  const refused = (reply: Reply, why: string) => expect([reply.ephemeral, reply.text]).toEqual([true, why]);
  const refusal = "✕ You can't post there. You need View Channel and Send Messages.";

  it.each([
    ['a picked channel they can only read', 'SendMessages', true],
    ["a picked channel they can't see", 'ViewChannel', true],
    ['the channel they are in, if they can only read it', 'SendMessages', false],
  ] as const)('refuses %s, and saves nothing', async (_what, denied, picked) => {
    const ana = a.member('ana');
    const news = a.channel('news');
    news.deniedTo.set(ana.id, denied);

    for (const weekly of [false, true]) {
      const reply = picked ? await create(ana, { channel: news, weekly }) : await create(ana, { weekly }, news);
      refused(reply, refusal);
    }
    await nothingHappened();
  });

  it("refuses another server's channel, even for an administrator", async () => {
    const boss = a.member('boss', { permissions: PermissionFlagsBits.Administrator });
    refused(await create(boss, { channel: b.channel('general') }), refusal);
    await nothingHappened();
  });

  it('posts where they can write, also from a channel where they only read', async () => {
    const ana = a.member('ana');
    const news = a.channel('news');
    news.deniedTo.set(ana.id, 'SendMessages');

    expect((await create(ana, { channel: a.channel('design') }, news)).text).toContain('**Sync** is on for');
    expect((await create(ana, { weekly: true })).text).toContain('**Sync** is on for');
    expect((await create(a.member('al'), {}, news)).text).toContain('**Sync** is on for');
    expect(['design', 'general', 'news'].map((name) => a.channel(name).sent.length)).toEqual([1, 1, 1]);
    expect(a.channel('general').sent[0]!.text).toContain('Repeats weekly');
  });

  it('goes by Send Messages in Threads in a thread', async () => {
    const [ana, al] = [a.member('ana'), a.member('al')];
    const news = a.channel('news');
    news.deniedTo.set(ana.id, 'SendMessagesInThreads');
    news.deniedTo.set(al.id, 'SendMessages');
    const thread = news.thread('plans');

    refused(await create(ana, {}, thread), "✕ You can't post there. You need View Channel and Send Messages in Threads.");
    await nothingHappened();

    expect((await create(al, {}, thread)).text).toContain('**Sync** is on for');
    expect(thread.sent).toHaveLength(1);
  });

  it('keeps a locked thread to those with Manage Threads', async () => {
    const thread = a.channel('news').thread('plans');
    thread.locked = true;

    const why = "✕ You can't post there. You need View Channel, Send Messages in Threads and Manage Threads.";
    refused(await create(a.member('ana'), {}, thread), why);
    await nothingHappened();

    const moderator = a.member('al', { permissions: PermissionFlagsBits.ManageThreads });
    expect((await create(moderator, {}, thread)).text).toContain('**Sync** is on for');
  });

  it.each(['ViewChannel', 'SendMessages', 'EmbedLinks'] as const)('says what lobo needs when only he is missing %s', async (missing) => {
    const news = a.channel('news');
    news.denied = missing;
    for (const [options, here] of [[{ channel: news }], [{}, news]] as const) {
      const reply = await create(a.member('ana'), options, here);
      refused(reply, "✕ I can't post there. I need View Channel, Send Messages, and Embed Links.");
    }
    await nothingHappened();
  });

  it('says what the person needs when both are missing something', async () => {
    const ana = a.member('ana');
    const news = a.channel('news');
    news.denied = 'EmbedLinks';
    news.deniedTo.set(ana.id, 'ViewChannel');
    refused(await create(ana, { channel: news }), refusal);
    await nothingHappened();
  });
});

describe('/team link', () => {
  const ACCOUNT = '712020:0b3c5b2a-1111-4c4c-8d8d-123456789abc';
  let bot: TestBot;
  let a: FakeServer;

  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    await bot.turnOn(a, 'team');
  });
  afterEach(() => bot.stop());

  const list = async () => (await bot.command(manager(a), 'team list')).text;

  it.each([
    '[me@acme.com](https://evil.example)',
    '[sign in](https://evil.example/?x=a@b.co)',
    `[me@acme.com](https://evil.example/people/${ACCOUNT}?x=1)`,
    'https://evil.example/a@b.co',
    'evil.example/a@b.co',
    'discord://a@b.co',
    '**ana**@acme.com',
    '`ana`@acme.com',
    '||ana||@acme.com',
    '<@123>@acme.com',
    'ana@acme.com)',
    'ana@acme.com https://evil.example',
  ])("refuses %j as a Jira email, and saves nothing", async (jira) => {
    const { text } = await bot.command(manager(a), 'team link', { github: 'ana', jira });
    expect(text).toBe('✕ Use the email you log into Jira with, or your Jira profile link.');
    expect(await list()).toContain('Nobody yet.');
  });

  it.each([
    ['Ana@Acme.com', 'ana\\@acme.com'],
    ['ana+jira@acme.com', 'ana+jira\\@acme.com'],
    ['ana_b.c-d@mail.acme.co.uk', 'ana\\_b.c-d\\@mail.acme.co.uk'],
    ["o'neil@acme.com", "o'neil\\@acme.com"],
    ['josé@müller.de', 'josé\\@müller.de'],
    // The same letters, written the way some Macs do.
    ['josé@müller.de'.normalize('NFD'), 'josé\\@müller.de'],
    ['संपर्क@डाटामेल.भारत', 'संपर्क\\@डाटामेल.भारत'],
    ['<ana@acme.com>', 'ana\\@acme.com'],
    ['mailto:ana@acme.com', 'ana\\@acme.com'],
  ])('takes the email %j', async (jira, shown) => {
    expect((await bot.command(manager(a), 'team link', { jira })).text).toContain(`Jira ${shown} (not matched yet)`);
    expect(await list()).toContain(`Jira ${shown} (not matched yet)`);
  });

  it.each([
    ACCOUNT,
    `https://acme.atlassian.net/jira/people/${ACCOUNT}`,
    `<https://acme.atlassian.net/jira/people/${ACCOUNT}>`,
    `my profile: https://acme.atlassian.net/jira/people/${ACCOUNT}`,
    `https://acme.atlassian.net/jira/people/${ACCOUNT}?ref=ana@acme.com`,
  ])('takes the Jira profile %j', async (jira) => {
    await bot.command(manager(a), 'team link', { jira });
    expect(await list()).toContain('Jira ✓');
    expect(await prisma.sdMember.findMany({ select: { jiraAccountId: true, jiraEmail: true } })).toEqual([{ jiraAccountId: ACCOUNT, jiraEmail: null }]);
  });

  it('shows a link that was saved as an email before as plain text, and keeps it', async () => {
    const ana = a.member('ana');
    const saved = '[ana@acme.com](https://evil.example)';
    await prisma.sdMember.create({ data: { guildId: a.id, userId: ana.id, jiraEmail: saved } });
    const shown = 'Jira \\[ana\\@acme.com\\](https\\://evil.example) (not matched yet)';
    expect(await list()).toContain(shown);
    // The answer to linking GitHub shows it too.
    expect((await bot.command(ana, 'team link', { github: 'ana' })).text).toContain(shown);
    expect((await prisma.sdMember.findFirst())!.jiraEmail).toBe(saved);
  });

  it('lists a full team, even with the longest emails saved before', async () => {
    const people = Array.from({ length: 25 }, (_, i) => ({
      guildId: a.id, userId: String(10n ** 19n + BigInt(i)), githubLogin: `${'g'.repeat(37)}${10 + i}`, jiraEmail: `[${'_'.repeat(5_900)}@b.co](https://evil.example)`,
    }));
    await prisma.sdMember.createMany({ data: people });
    const text = await list();
    for (const { userId } of people) expect(text).toContain(`<@${userId}>`);
  });

  it("repeats what isn't a GitHub username as plain text", async () => {
    const { text } = await bot.command(manager(a), 'team link', { github: '[ana](https://evil.example)' });
    expect(text).toBe('✕ "\\[ana\\](https\\://evil.example)" isn\'t a GitHub username.');
  });

  describe('with an email that Jira looks up', () => {
    const profile = `https://acme.atlassian.net/jira/people/${ACCOUNT}`;
    let acme: FakeJiraSite;

    beforeEach(async () => {
      acme = bot.atlassian.site('Acme');
      acme.people.push({ email: 'twins@acme.com', accountId: 'acc-1' }, { email: 'twins@acme.com', accountId: 'acc-2' });
      await bot.connectJira(manager(a), { sites: [acme] });
    });

    it.each([
      ['nobody', 'typo@acme.com'],
      ['several people', 'twins@acme.com'],
    ])("keeps the linked account when it matches %s, and says nothing changed", async (_, jira) => {
      const ana = a.member('ana');
      await bot.command(ana, 'team link', { github: 'ana', jira: profile });
      const { text } = await bot.command(ana, 'team link', { jira });
      expect(text).toBe(
        `✕ Nothing changed. <@${ana.id}> · GitHub \`ana\` · Jira ✓\n` +
          "Jira didn't match that email to exactly one person. I kept the Jira account that was already linked. " +
          'To change it, paste your Jira profile link in `jira`.',
      );
      expect(await list()).toContain(`<@${ana.id}> · GitHub \`ana\` · Jira ✓`);
    });

    it("keeps the right person's account when a manager links them, and still saves the GitHub name", async () => {
      const [ana, ben] = [a.member('ana'), a.member('ben')];
      await bot.command(manager(a), 'team link', { member: ben, jira: profile });
      const { text } = await bot.command(manager(a), 'team link', { member: ben, github: 'ben', jira: 'typo@acme.com' });
      expect(text).toBe(
        `✓ Linked. <@${ben.id}> · GitHub \`ben\` · Jira ✓\n` +
          "Jira didn't match that email to exactly one person. I kept the Jira account that was already linked. " +
          'To change it, paste their Jira profile link in `jira`.',
      );

      // Ana has no account to keep, so the email is saved, and Ben's account isn't involved.
      const first = await bot.command(manager(a), 'team link', { member: ana, github: 'ana', jira: 'typo@acme.com' });
      expect(first.text).toBe(
        `✓ Linked. <@${ana.id}> · GitHub \`ana\` · Jira typo\\@acme.com (not matched yet)\n` +
          "Jira didn't match that email to exactly one person. To count their Jira work now, paste their Jira profile link in `jira` instead.",
      );
      expect((await list()).split('\n').slice(-2)).toEqual([
        `<@${ben.id}> · GitHub \`ben\` · Jira ✓`,
        `<@${ana.id}> · GitHub \`ana\` · Jira typo\\@acme.com (not matched yet)`,
      ]);
    });

    it('replaces the account with the one person it matches, in that server only', async () => {
      const b = bot.server('Beta');
      await bot.turnOn(b, 'team');
      const ana = a.member('ana');
      const inB = b.member(ana.user);
      acme.people.push({ email: 'ana@acme.com', accountId: 'acc-ana' });
      const saved = (guildId: string) =>
        prisma.sdMember.findMany({ where: { guildId }, select: { githubLogin: true, jiraAccountId: true, jiraEmail: true } });

      for (const member of [ana, inB]) await bot.command(member, 'team link', { jira: profile });
      const { text } = await bot.command(ana, 'team link', { github: 'ana', jira: 'ana@acme.com' });
      expect(text).toBe(`✓ Linked. <@${ana.id}> · GitHub \`ana\` · Jira ✓`);
      const replaced = [{ githubLogin: 'ana', jiraAccountId: 'acc-ana', jiraEmail: 'ana@acme.com' }];
      expect(await saved(a.id)).toEqual(replaced);

      // The email that didn't match isn't left next to the account that stays.
      await bot.command(ana, 'team link', { jira: 'typo@acme.com' });
      expect(await saved(a.id)).toEqual(replaced);
      expect(await saved(b.id)).toEqual([{ githubLogin: null, jiraAccountId: ACCOUNT, jiraEmail: null }]);
    });

    it("says nothing changed when Jira can't be asked either", async () => {
      const ana = a.member('ana');
      await bot.command(ana, 'team link', { jira: profile });
      acme.respond = () => new Response(null, { status: 503 });
      const { text } = await bot.command(ana, 'team link', { jira: 'typo@acme.com' });
      expect(text).toContain(`✕ Nothing changed. <@${ana.id}> · no GitHub · Jira ✓\nJira isn't answering right now.`);
      expect(text).toContain('I kept the Jira account');
    });

    it('never mixes up two links for the same person at the same moment', async () => {
      const ana = a.member('ana');
      // The profile link goes out right before the first query of the other command, then the second, and so on.
      for (let query = 1; ; query++) {
        let left = query;
        let other: Promise<unknown> | undefined;
        step.before = async () => {
          if (--left > 0) return;
          step.before = null;
          other = bot.command(ana, 'team link', { jira: profile });
        };
        await bot.command(ana, 'team link', { jira: 'typo@acme.com' });
        step.before = null;
        if (!other) {
          // Enough to have been there for each part of the lookup and the save.
          expect(query).toBeGreaterThan(4);
          break;
        }
        await other;
        const saved = await prisma.sdMember.findMany({ select: { jiraAccountId: true, jiraEmail: true } });
        expect([query, saved]).toEqual([query, [{ jiraAccountId: ACCOUNT, jiraEmail: null }]]);
        await bot.command(ana, 'team unlink');
      }
    });
  });
});
