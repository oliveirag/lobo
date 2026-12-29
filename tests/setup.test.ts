import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { buttonIn, startBot, type TestBot } from './bot.js';
import type { FakeMember, FakeMessage, FakeServer } from './discord.js';

const manager = (server: FakeServer, name = 'mia') => server.member(name, { permissions: PermissionFlagsBits.ManageGuild });

describe('/setup', () => {
  let bot: TestBot;
  let a: FakeServer;
  let b: FakeServer;
  let mia: FakeMember;

  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    b = bot.server('Beta');
    mia = manager(a);
  });
  afterEach(() => bot.stop());

  const open = async (member: FakeMember): Promise<FakeMessage> => (await bot.command(member, 'setup')).answer;
  /** What the panel says is on, by the names in it. */
  const on = (panel: FakeMessage) => [...panel.text.matchAll(/^● \*\*(.+?)\*\*/gm)].map((m) => m[1]);
  const off = (panel: FakeMessage) => [...panel.text.matchAll(/^○ \*\*(.+?)\*\*/gm)].map((m) => m[1]);
  /** Ticks or unticks features in the menu. The rest stays the way the panel shows it. */
  function toggle(member: FakeMember, panel: FakeMessage, ...names: string[]) {
    const menu = panel.menu!;
    const flip = menu.options.filter((o) => (o.default ?? false) !== names.includes(o.label));
    return bot.choose(member, menu, ...flip.map((o) => o.value));
  }

  it('shows a manager what is on in a new server, privately', async () => {
    const reply = await bot.command(mia, 'setup');
    expect(reply.ephemeral).toBe(true);
    expect(on(reply.answer)).toEqual([
      'Automod', 'Chat', 'Fun', 'Moderation', 'Roles', 'Utilities', 'Logs', 'Suggestions', 'Welcome messages',
    ]);
    expect(off(reply.answer)).toEqual(['GitHub and Jira posts', 'Team tools']);
    expect(reply.answer.menu!.options.filter((o) => o.default).map((o) => o.label)).toEqual(on(reply.answer));
    expect(a.channel('general').sent).toEqual([]);
  });

  it('refuses members without Manage Server', async () => {
    const reply = await bot.command(a.member('ana'), 'setup');
    expect(reply.text).toMatch(/don't have permission/);
    expect(reply.ephemeral).toBe(true);
  });

  it('turns features on and off in that server only, and shows it the next time', async () => {
    const panel = await open(mia);
    await toggle(mia, panel, 'Team tools', 'Fun');
    expect(on(panel)).toContain('Team tools');
    expect(off(panel)).toEqual(['Fun', 'GitHub and Jira posts']);

    expect((await bot.command(a.member('ana'), 'team list')).text).toContain('Nobody yet.');
    expect((await bot.command(a.member('ana'), 'coinflip')).text).toContain('off in this server');
    expect((await bot.command(b.member('ben'), 'coinflip')).text).toMatch(/heads|tails/i);
    expect((await bot.command(b.member('ben'), 'team list')).text).toContain('off in this server');

    bot = await bot.restart();
    const again = await open(mia);
    expect(again.text).toBe((await open(mia)).text);
    expect(off(again)).toEqual(['Fun', 'GitHub and Jira posts']);
    await toggle(mia, again, 'Fun');
    expect(off(again)).toEqual(['GitHub and Jira posts']);
  });

  it('never undoes what another manager changed meanwhile', async () => {
    const mine = await open(mia);
    const theirs = await open(manager(a, 'max'));
    await toggle(manager(a, 'max'), theirs, 'Team tools');
    await toggle(mia, mine, 'Fun');
    expect(on(mine)).toContain('Team tools');
    expect(off(mine)).toEqual(['Fun', 'GitHub and Jira posts']);
  });

  it("stops working for a manager who lost Manage Server, and doesn't change anything", async () => {
    const panel = await open(mia);
    const logs = (await openFeature(mia, panel, 'Logs')).channelMenu!;
    const demoted = a.member(mia.user);
    const tries = [
      await toggle(demoted, await open(mia), 'Fun'),
      await bot.pick(demoted, logs, a.channel('mod-log')),
      await bot.click(demoted, buttonIn(logs.message, 'Back')),
    ];
    for (const reply of tries) {
      expect(reply.text).toMatch(/don't have permission/);
      expect(reply.ephemeral).toBe(true);
    }
    const now = await open(manager(a));
    expect(on(now)).toContain('Fun');
    expect(now.text).toContain('Logs need a channel');
  });

  it('keeps old panels working after a restart', async () => {
    const panel = await open(mia);
    bot = await bot.restart();
    await toggle(mia, panel, 'Fun');
    expect(off(panel)).toContain('Fun');
  });

  /** Opens a feature's own screen, which replaces the panel. */
  async function openFeature(member: FakeMember, panel: FakeMessage, name: string): Promise<FakeMessage> {
    await bot.click(member, buttonIn(panel, name));
    return panel;
  }

  describe('choosing a channel', () => {
    it('sends logs there, in that server only', async () => {
      const panel = await open(mia);
      expect(panel.text).toContain('Logs need a channel');
      await openFeature(mia, panel, 'Logs');
      expect(panel.channelMenu!.picked).toBeNull();
      await bot.pick(mia, panel.channelMenu!, a.channel('mod-log'));
      expect(panel.text).toContain(`Logs now post in ${a.channel('mod-log')}`);
      expect(panel.channelMenu!.picked).toBe(a.channel('mod-log').id);
      await bot.click(mia, buttonIn(panel, 'Back'));
      expect(panel.text).toContain(`Logs post in ${a.channel('mod-log')}`);

      for (const server of [a, b]) await bot.memberJoins(server.member('cy'));
      expect(a.channel('mod-log').sent).toHaveLength(1);
      expect((await open(manager(b))).text).toContain('Logs need a channel');
    });

    it('moves only the logs that were already on', async () => {
      await bot.command(mia, 'config logs set', { kind: 'members', channel: a.channel('old') });
      await bot.command(mia, 'config logs set', { kind: 'voice', channel: a.channel('other') });
      const panel = await openFeature(mia, await open(mia), 'Logs');
      expect(panel.text).toContain(`Logs post in ${a.channel('old')} and ${a.channel('other')}`);
      expect(panel.text).toContain('Off: messages, roles, modlog');
      expect(panel.channelMenu!.picked).toBeNull();

      await bot.pick(mia, panel.channelMenu!, a.channel('mod-log'));
      const shown = (await bot.command(mia, 'config logs show')).text;
      expect(shown).toContain(`**members** ${a.channel('mod-log')}`);
      expect(shown).toContain(`**voice** ${a.channel('mod-log')}`);
      expect(shown).toContain('**messages** off');
    });

    it('greets new members there, and keeps the message a manager wrote', async () => {
      await bot.command(mia, 'config welcome join', { channel: a.channel('old'), message: 'Hi {username}', embed: false });
      const panel = await openFeature(mia, await open(mia), 'Welcome messages');
      await bot.pick(mia, panel.channelMenu!, a.channel('lobby'));
      await bot.memberJoins(a.member('cy'));
      expect(a.channel('lobby').sent.map((m) => m.text)).toEqual(['Hi cy']);
      expect(a.channel('old').sent).toEqual([]);
    });

    it('takes suggestions there', async () => {
      const panel = await openFeature(mia, await open(mia), 'Suggestions');
      await bot.pick(mia, panel.channelMenu!, a.channel('ideas'));
      expect(panel.text).toContain(`Suggestions now post in ${a.channel('ideas')}`);
      await bot.command(mia, 'config suggestions channel', { channel: a.channel('ideas'), threads: false });
      await bot.command(a.member('ana'), 'suggest', { idea: 'More dogs' });
      expect(a.channel('ideas').sent[0]!.text).toContain('More dogs');
    });

    it('posts the deadline board there, once', async () => {
      const panel = await open(mia);
      await toggle(mia, panel, 'Team tools');
      expect(panel.text).toContain('Deadline reminders and the board need a channel');
      await openFeature(mia, panel, 'Team tools');
      for (let i = 0; i < 2; i++) await bot.pick(mia, panel.channelMenu!, a.channel('deadlines'));
      expect(a.channel('deadlines').sent.map((m) => m.text)).toEqual([expect.stringContaining('Upcoming deadlines')]);
    });

    it('posts the board when the channel is picked again after a hiccup', async () => {
      const panel = await open(mia);
      await toggle(mia, panel, 'Team tools');
      await openFeature(mia, panel, 'Team tools');
      const menu = panel.channelMenu!;
      a.channel('deadlines').failWith = new Error('Discord hiccup');
      await bot.pick(mia, menu, a.channel('deadlines'));
      expect(bot.errors.splice(0)).toHaveLength(1);
      a.channel('deadlines').failWith = null;
      await bot.pick(mia, menu, a.channel('deadlines'));
      expect(a.channel('deadlines').sent).toHaveLength(1);
    });

    it("says which permissions are missing, and doesn't change anything", async () => {
      a.channel('staff').denied = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.EmbedLinks];
      const panel = await openFeature(mia, await open(mia), 'Logs');
      await bot.pick(mia, panel.channelMenu!, a.channel('staff'));
      expect(panel.text).toContain(`I can't post in ${a.channel('staff')}. I'm missing View Channel and Embed Links there.`);
      expect(panel.text).not.toContain('Send Messages');
      expect(panel.channelMenu!.picked).toBeNull();

      a.channel('staff').denied = [];
      await bot.pick(mia, panel.channelMenu!, a.channel('staff'));
      expect(panel.text).toContain(`Logs now post in ${a.channel('staff')}`);
      expect(panel.text).not.toContain("can't post");
    });

    it("says when lobo can't post in the chosen channel anymore, and why", async () => {
      const panel = await openFeature(mia, await open(mia), 'Logs');
      await bot.pick(mia, panel.channelMenu!, a.channel('mod-log'));
      a.channel('mod-log').denied = PermissionFlagsBits.SendMessages;
      const problem = `I can't post in ${a.channel('mod-log')}. I'm missing Send Messages there.`;
      const again = await open(mia);
      expect(again.text).toContain(problem);
      expect(again.text).not.toContain('Logs post in');
      expect((await openFeature(mia, again, 'Logs')).text).toContain(problem);
      a.channel('mod-log').denied = [];
      expect((await open(mia)).text).toContain(`Logs post in ${a.channel('mod-log')}`);
    });

    it('says when one of several log channels is gone, and that picking one moves them all', async () => {
      await bot.command(mia, 'config logs set', { kind: 'members', channel: a.channel('old') });
      await bot.command(mia, 'config logs set', { kind: 'voice', channel: a.channel('other') });
      expect((await openFeature(mia, await open(mia), 'Logs')).text).toContain('Picking one moves them all there');
      a.channel('other').delete();
      const panel = await open(mia);
      expect(panel.text).toContain(`Logs post in ${a.channel('old')}.`);
      expect(panel.text).toContain('Another channel they used is gone');
    });

    it('also needs to open threads for suggestions, unless they are off', async () => {
      a.channel('ideas').denied = PermissionFlagsBits.CreatePublicThreads;
      const panel = await openFeature(mia, await open(mia), 'Suggestions');
      await bot.pick(mia, panel.channelMenu!, a.channel('ideas'));
      expect(panel.text).toContain("I'm missing Create Public Threads there.");
      await bot.command(mia, 'config suggestions channel', { channel: a.channel('old'), threads: false });
      await bot.pick(mia, panel.channelMenu!, a.channel('ideas'));
      expect(panel.text).toContain(`Suggestions now post in ${a.channel('ideas')}`);
    });

    it('says so when the channel was deleted, before or after choosing it', async () => {
      const panel = await openFeature(mia, await open(mia), 'Logs');
      const gone = a.channel('gone');
      gone.delete();
      await bot.pick(mia, panel.channelMenu!, gone);
      expect(panel.text).toContain("I can't find that channel");
      expect(panel.text).toContain('Logs need a channel');

      const second = a.channel('second');
      await bot.pick(mia, panel.channelMenu!, second);
      second.delete();
      const again = await open(mia);
      expect(again.text).toContain('Logs lost their channel');
      expect((await openFeature(mia, again, 'Logs')).channelMenu!.picked).toBeNull();
      await bot.pick(mia, again.channelMenu!, a.channel('third'));
      expect(again.text).toContain(`Logs now post in ${a.channel('third')}`);
    });

    it("never takes another server's channel", async () => {
      const panel = await openFeature(mia, await open(mia), 'Logs');
      await bot.pick(mia, panel.channelMenu!, b.channel('general'));
      expect(panel.text).toContain("I can't find that channel");
      expect((await open(mia)).text).toContain('Logs need a channel');
      await bot.memberJoins(a.member('cy'));
      expect(b.channel('general').sent).toEqual([]);
    });

    it("says nothing about lobo's permissions in another server's channel", async () => {
      const panel = await openFeature(mia, await open(mia), 'Logs');
      for (const denied of [PermissionFlagsBits.SendMessages, PermissionFlagsBits.ViewChannel]) {
        b.channel('general').denied = denied;
        await bot.pick(mia, panel.channelMenu!, b.channel('general'));
        expect(panel.text).toContain("I can't find that channel");
        expect(panel.text).not.toContain("I'm missing");
      }
    });

    it('turns on every kind of log or none', async () => {
      const panel = await openFeature(mia, await open(mia), 'Logs');
      await prisma.$executeRawUnsafe(
        "CREATE TRIGGER broken BEFORE INSERT ON LogRoute WHEN NEW.kind = 'roles' BEGIN SELECT RAISE(ABORT, 'broken'); END",
      );
      try {
        await bot.pick(mia, panel.channelMenu!, a.channel('mod-log'));
      } finally {
        await prisma.$executeRawUnsafe('DROP TRIGGER broken');
      }
      expect(bot.errors.splice(0)).toHaveLength(1);
      expect((await open(mia)).text).toContain('Logs need a channel');
      await bot.pick(mia, panel.channelMenu!, a.channel('mod-log'));
      expect(panel.text).not.toContain('Off:');
    });

    it('needs to read old messages where it updates its own', async () => {
      const panel = await open(mia);
      await toggle(mia, panel, 'Team tools');
      a.channel('quiet').denied = PermissionFlagsBits.ReadMessageHistory;
      for (const name of ['Team tools', 'Suggestions']) {
        const screen = await openFeature(mia, await open(mia), name);
        await bot.pick(mia, screen.channelMenu!, a.channel('quiet'));
        expect(screen.text).toContain("I'm missing Read Message History there.");
      }
      expect(a.channel('quiet').sent).toEqual([]);
    });

    it('asks for the same in /config, and keeps the old channel', async () => {
      await toggle(mia, await open(mia), 'Team tools');
      const [old, quiet] = [a.channel('old'), a.channel('quiet')];
      const settings = { team: 'config team deadlines', suggestions: 'config suggestions channel' };
      quiet.denied = [PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ReadMessageHistory];
      for (const [module, command] of Object.entries(settings)) {
        await bot.command(mia, command, { channel: old });
        const { text } = await bot.command(mia, command, { channel: quiet });
        expect(text).toContain(`I can't post in ${quiet}. I'm missing Embed Links and Read Message History there.`);
        const shown = (await bot.command(mia, `config ${module} show`)).text;
        expect(shown).toContain(`${old}`);
        expect(shown).not.toContain(`${quiet}`);
      }
      expect(quiet.sent).toEqual([]);

      quiet.denied = [];
      for (const command of Object.values(settings)) {
        expect((await bot.command(mia, command, { channel: quiet })).text).toMatch(new RegExp(`^✓ .* ${quiet}`));
      }
    });

    it('offers to go without threads in /config when only those are missing', async () => {
      const ideas = a.channel('ideas');
      ideas.denied = PermissionFlagsBits.CreatePublicThreads;
      const refused = (await bot.command(mia, 'config suggestions channel', { channel: ideas })).text;
      expect(refused).toBe(`✕ I can't open threads in ${ideas}. Allow Create Public Threads there, or set \`threads\` to false.`);
      expect((await bot.command(mia, 'config suggestions show')).text).toContain('**Channel** off');
      expect((await bot.command(mia, 'config suggestions channel', { channel: ideas, threads: false })).text).toContain(`Suggestions go to ${ideas}.`);

      // Without threads, that wouldn't help.
      ideas.denied = PermissionFlagsBits.ReadMessageHistory;
      const other = (await bot.command(mia, 'config suggestions channel', { channel: ideas })).text;
      expect(other).toMatch(/I'm missing Read Message History there\.$/);
    });

    it('sends a new menu each time, so the same channel can be picked again', async () => {
      const panel = await openFeature(mia, await open(mia), 'Logs');
      const first = panel.channelMenu!;
      a.channel('staff').denied = PermissionFlagsBits.SendMessages;
      await bot.pick(mia, first, a.channel('staff'));
      expect(panel.channelMenu!.customId).not.toBe(first.customId);
    });

    it('goes back when the feature was turned off meanwhile', async () => {
      const panel = await open(mia);
      const old = await openFeature(mia, await open(mia), 'Logs');
      await toggle(mia, panel, 'Logs');
      await bot.pick(mia, old.channelMenu!, a.channel('mod-log'));
      expect(old.text).toContain('Logs is off now, so nothing changed');
      expect(off(old)).toContain('Logs');
      expect(old.channelMenu).toBeNull();
      await toggle(mia, old, 'Logs');
      expect(old.text).toContain('Logs need a channel');
    });
  });

  describe('GitHub and Jira', () => {
    const JIRA_SIGN_IN = '/config team jira';

    async function openBoth(member: FakeMember) {
      for (const module of ['dev', 'team'] as const) await bot.turnOn(member.guild, module);
      const feeds = (await openFeature(member, await open(member), 'GitHub and Jira posts')).text;
      const team = (await openFeature(member, await open(member), 'Team tools')).text;
      return { feeds, team };
    }

    it('explains how to add a feed, and that sprints need something else', async () => {
      const { feeds } = await openBoth(mia);
      expect(feeds).toContain('/config dev add');
      expect(feeds).toContain('**GitHub**: nothing followed yet');
      expect(feeds).toContain('**Jira**: nothing followed yet');
      expect(feeds).toMatch(/`\/sprint` needs .*Team tools/);
    });

    it('shows what this server follows, without the address or the secret', async () => {
      await bot.turnOn(a, 'dev');
      const hook = await bot.followRepo(mia, 'o/r', a.channel('dev'));
      await bot.followRepo(mia, 'o/two', a.channel('dev'));
      await bot.followProject(mia, 'APP', a.channel('dev'));
      const { feeds } = await openBoth(mia);
      expect(feeds).toContain('**GitHub**: 2 repos');
      expect(feeds).toContain('**Jira**: 1 project');
      expect(feeds).not.toContain(hook.secret);
      expect(feeds).not.toContain(hook.url);
      expect((await openBoth(manager(b))).feeds).toContain('**GitHub**: nothing followed yet');
    });

    it("offers the Jira sign-in only to lobo's owner while Atlassian lets nobody else in", async () => {
      await bot.stop();
      bot = await startBot({ ownerIds: [mia.id] });
      a = bot.server('Alpha');
      const owner = Object.assign(manager(a), { user: mia.user });
      a.members.cache.set(owner.id, owner);
      const mine = (await openBoth(owner)).team;
      expect(mine).toContain(JIRA_SIGN_IN);
      expect(mine).toContain('separate from Jira posts');
      const theirs = (await openBoth(manager(bot.server('Beta')))).team;
      expect(theirs).not.toContain(JIRA_SIGN_IN);
      expect(theirs).toContain("isn't open to other servers yet");
    });

    it('shows which Jira this server signed in to, to any manager here', async () => {
      await bot.turnOn(a, 'team');
      await bot.connectJira(mia, { sites: [bot.atlassian.site('Acme')] });
      expect((await openBoth(manager(a, 'max'))).team).toContain('signed in to **Acme**');
      expect((await openBoth(manager(b))).team).not.toContain('Acme');
    });

    it("doesn't call Jira signed in when lobo can't use the sign-in anymore", async () => {
      await bot.turnOn(a, 'team');
      await bot.connectJira(mia, { sites: [bot.atlassian.site('Acme')] });
      bot = await bot.restart(undefined, { atlassian: undefined });
      const { team } = await openBoth(mia);
      expect(team).not.toContain('signed in');
      expect(team).toContain("isn't available right now");
    });

    it("says when lobo's host hasn't set up connecting", async () => {
      await bot.stop();
      bot = await startBot({ encryptionKey: undefined, atlassian: undefined });
      const { feeds, team } = await openBoth(manager(bot.server('Alpha')));
      expect(feeds).toContain("Connecting GitHub isn't available right now");
      expect(feeds).toContain("Connecting Jira isn't available right now");
      expect(team).toContain("Connecting Jira isn't available right now");
    });
  });

  it('shows where standups and the digest post', async () => {
    await bot.turnOn(a, 'team');
    const before = (await openFeature(mia, await open(mia), 'Team tools')).text;
    expect(before).toContain('**Standups**: off. Start them with `/standup config`');
    await bot.command(mia, 'standup config', { channel: a.channel('team'), time: '10am' });
    await bot.command(mia, 'config team digest', { channel: a.channel('digest') });
    const after = (await openFeature(mia, await open(mia), 'Team tools')).text;
    expect(after).toContain(`**Standups**: ${a.channel('team')}`);
    expect(after).toContain(`**Weekly digest**: ${a.channel('digest')}`);
  });

  it('shows which automod rules and automatic roles are on', async () => {
    const before = (await open(mia)).text;
    expect(before).toContain('No rules on, so it does nothing');
    expect(before).toContain('New members get no role');
    await bot.command(mia, 'config automod rule', { name: 'invites', enabled: true });
    await bot.command(a.member('mo', { permissions: PermissionFlagsBits.ManageGuild, rank: 50 }), 'config roles autorole-add', { role: a.role('New') });
    const after = (await open(mia)).text;
    expect(after).toContain('Rules on: invites');
    expect(after).toContain('get 1 role');
  });

  it('fits in one message with everything on and set up', async () => {
    await bot.turnOn(a, 'dev');
    const panel = await open(mia);
    await toggle(mia, panel, 'Team tools');
    expect(off(panel)).toEqual([]);
    expect(panel.buttons.map((b) => b.label)).toEqual(['Logs', 'Suggestions', 'Welcome messages', 'GitHub and Jira posts', 'Team tools']);
  });

  it("isn't blocked by a server with nothing on", async () => {
    const panel = await open(mia);
    await bot.choose(mia, panel.menu!);
    expect(on(panel)).toEqual([]);
    await bot.choose(mia, panel.menu!, 'fun');
    expect(on(panel)).toEqual(['Fun']);
  });

  it('works when the host left out every feature', async () => {
    await bot.stop();
    bot = await startBot({ enabledModules: ['core'] });
    const panel = await open(manager(bot.server('Alpha')));
    expect(panel.text).toContain('Set up lobo');
    expect(panel.menu).toBeNull();
  });
});

describe('a server that never ran /setup', () => {
  let bot: TestBot;
  let a: FakeServer;

  beforeEach(async () => {
    bot = await startBot({ gemini: { apiKey: 'test', model: 'test' } });
    a = bot.server('Alpha');
  });
  afterEach(() => bot.stop());

  it('has chat, fun, utilities and moderation working', async () => {
    const general = a.channel('general');
    expect((await bot.command(a.member('ana'), 'coinflip')).text).toMatch(/heads|tails/i);
    expect((await bot.command(a.member('ana'), 'remind set', { when: '1h', about: 'tea' })).text).toContain('<t:');
    expect((await bot.command(a.member('ana'), 'ask', { question: 'hi' })).text).toContain('woof');
    const mod = a.member('mod', { permissions: PermissionFlagsBits.ModerateMembers, rank: 50 });
    expect((await bot.command(mod, 'warn', { user: a.member('cy'), reason: 'spam' }, general)).text).toContain('cy');
  });

  it("gives nobody moderation they don't have in Discord", async () => {
    const reply = await bot.command(a.member('ana'), 'warn', { user: a.member('cy'), reason: 'spam' });
    expect(reply.text).toMatch(/don't have permission/);
  });

  it('gets no automod, logs, welcome messages or automatic roles', async () => {
    const general = a.channel('general');
    a.role('New');
    const cy = a.member('cy');
    await bot.memberJoins(cy);
    for (let i = 0; i < 10; i++) await bot.say(cy, 'discord.gg/spam https://spam.example', general);
    await bot.memberLeaves(cy);
    expect(general.messages.cache.size).toBe(10);
    expect(general.sent).toEqual([]);
    expect(cy.roleNames).toEqual([]);
    expect(cy.user.dms).toEqual([]);
  });
});
