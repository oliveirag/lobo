import { fileURLToPath } from 'node:url';
import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearGuildConfigCache } from '../src/core/guildConfig.js';
import { buildRegistry, loadModules } from '../src/core/loader.js';
import { prisma } from '../src/db.js';
import { startBot, type TestBot } from './bot.js';
import type { FakeServer } from './discord.js';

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
    expect(off.text).toContain('/config modules enable module:team');

    await bot.command(manager(a), 'config modules enable', { module: 'team' });
    expect((await bot.command(a.member('al'), 'team list')).text).toContain('Nobody yet.');
    expect((await bot.command(b.member('ben'), 'team list')).text).toContain('off in this server');
  });

  it.each(['team', 'deadline', 'meeting', 'standup', 'sprint', 'progress'])('keeps /%s, which says Team tools are off', async (name) => {
    const path = { team: 'team list', deadline: 'deadline list', meeting: 'meeting list', standup: 'standup off' }[name] ?? name;
    expect((await bot.command(manager(a), path)).text).toContain('/config modules enable module:team');
  });

  it('says the same for settings of a module that is off', async () => {
    const team = await bot.command(manager(a), 'config team show');
    expect(team.text).toContain('/config modules enable module:team');
    const feeds = await bot.command(manager(a), 'config dev list');
    expect(feeds.text).toContain('/config modules enable module:dev');
  });

  it('never mentions Senior Design', async () => {
    const modules = await loadModules(fileURLToPath(new URL('../src/modules', import.meta.url)), null);
    const shown = [...buildRegistry(modules).commands.values()].map(({ command }) => JSON.stringify(command.data.toJSON()));
    shown.push((await bot.command(manager(a), 'config view')).text);
    await bot.command(manager(a), 'config modules enable', { module: 'team' });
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
    for (const [server, channel] of [[a, devA], [b, devB]] as const) {
      await bot.command(manager(server), 'config modules enable', { module: 'dev' });
      await bot.command(manager(server), 'config dev add', { source: 'github', target: 'o/r', channel });
    }
    await bot.command(manager(b), 'config modules disable', { module: 'dev' });

    await bot.github('release', {
      action: 'published',
      repository: { full_name: 'o/r' },
      release: { tag_name: 'v1', name: 'First', prerelease: false, html_url: 'https://github.com/o/r/releases/v1', author: { login: 'gui' } },
      sender: { login: 'gui' },
    });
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
    for (const server of [a, b]) await bot.command(manager(server), 'config modules enable', { module: 'team' });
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
