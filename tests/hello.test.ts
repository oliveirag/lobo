import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db.js';
import { startBot, type TestBot } from './bot.js';
import { apiError, type FakeServer } from './discord.js';

const texts = (server: FakeServer) => [...server.channels.cache.values()].flatMap((c) => c.sent.map((m) => m.text));

describe('saying hello', () => {
  let bot: TestBot;
  let a: FakeServer;

  /** A server that never had lobo in it. */
  function newServer(name: string): FakeServer {
    const server = bot.server(name);
    bot.client.guilds.cache.delete(server.id);
    return server;
  }

  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    a.channel('general');
    await bot.connected();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await bot.stop();
  });

  it('posts one hello in the system channel when lobo joins, and only there', async () => {
    const b = newServer('Beta');
    b.channel('rules');
    b.systemChannel = b.channel('lobby');
    await bot.addedTo(b);

    expect(b.channel('lobby').sent).toHaveLength(1);
    expect(b.channel('lobby').sent[0]!.text).toContain('/setup');
    expect(texts(b)).toHaveLength(1);
    expect(texts(a)).toEqual([]);
  });

  it('uses the first text channel he can talk in when there is no system channel', async () => {
    const b = newServer('Beta');
    // Shown under a category, so below every channel without one.
    b.channel('projects').parent = { rawPosition: 0 };
    b.channel('staff').denied = PermissionFlagsBits.ViewChannel;
    b.channel('rules').denied = PermissionFlagsBits.SendMessages;
    b.channel('general');
    b.channel('offtopic');
    await bot.addedTo(b);

    expect(b.channel('general').sent).toHaveLength(1);
    expect(texts(b)).toHaveLength(1);
  });

  it("uses another channel when he can't talk in the system channel", async () => {
    const b = newServer('Beta');
    b.systemChannel = b.channel('lobby');
    b.channel('lobby').denied = PermissionFlagsBits.SendMessages;
    b.channel('general');
    await bot.addedTo(b);
    expect(b.channel('general').sent).toHaveLength(1);
  });

  it('tries the next channel when Discord refuses the first one', async () => {
    const b = newServer('Beta');
    b.systemChannel = b.channel('lobby');
    b.channel('lobby').failWith = apiError(50013);
    b.channel('general');
    await bot.addedTo(b);
    expect(b.channel('general').sent).toHaveLength(1);
  });

  it("joins without errors when he can't talk anywhere, and /setup still works", async () => {
    const b = newServer('Beta');
    b.systemChannel = b.channel('lobby');
    b.channel('lobby').denied = PermissionFlagsBits.SendMessages;
    await bot.addedTo(b);
    expect(texts(b)).toEqual([]);

    const mia = b.member('mia', { permissions: PermissionFlagsBits.ManageGuild });
    const setup = await bot.command(mia, 'setup', {}, b.channel('lobby'));
    expect(setup.text).toContain('Set up lobo');
  });

  describe('once per join', () => {
    let b: FakeServer;
    const hellos = () => b.channel('general').sent.length;

    beforeEach(() => {
      b = newServer('Beta');
      b.channel('general');
    });

    it('stays quiet in servers he was already in, the first time this version starts', async () => {
      const c = bot.server('Gamma');
      c.channel('general');
      c.available = false;
      // As if this version never ran before.
      await prisma.server.deleteMany();
      bot = await bot.restart();
      expect(texts(a)).toEqual([]);

      await bot.recovers(c);
      await bot.outage(a);
      await bot.recovers(a);
      bot = await bot.restart();
      expect([...texts(a), ...texts(c)]).toEqual([]);
    });

    it('stays quiet when an old server comes back before the first start is finished', async () => {
      await prisma.server.deleteMany();
      await bot.outage(a);
      await bot.recovers(a);
      expect(texts(a)).toEqual([]);
    });

    it("doesn't repeat it after a restart or an outage", async () => {
      await bot.addedTo(b);
      await bot.outage(b);
      await bot.recovers(b);
      bot = await bot.restart();
      // Discord can also announce a server he is in as if it were new.
      await bot.client.emit('guildCreate', b);
      expect(hellos()).toBe(1);
    });

    it('says it again when a server removes him and adds him back', async () => {
      await bot.addedTo(b);
      await bot.removedFrom(b);
      vi.setSystemTime(Date.now() + 60_000);
      await bot.addedTo(b);
      expect(hellos()).toBe(2);
      expect(texts(a)).toEqual([]);
    });

    it('says it once when Discord tells him about one join twice at the same time', async () => {
      await Promise.all([bot.addedTo(b), bot.recovers(b)]);
      expect(hellos()).toBe(1);
    });

    it('says it when the join happened while he was reconnecting', async () => {
      bot.joins(b);
      await bot.recovers(b);
      expect(hellos()).toBe(1);
    });

    it('says it when he starts again, if someone added him while he was off', async () => {
      bot = await bot.restart(() => bot.joins(b));
      expect(hellos()).toBe(1);
      bot = await bot.restart();
      expect(hellos()).toBe(1);
    });

    it('never says it more than a day late', async () => {
      bot = await bot.restart(() => {
        bot.joins(b);
        vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
      });
      expect(hellos()).toBe(0);
    });

    it('waits for a server he joins during an outage', async () => {
      b.available = false;
      await bot.addedTo(b);
      expect(hellos()).toBe(0);
      await bot.recovers(b);
      expect(hellos()).toBe(1);
    });

    it('greets the very first server he ever joins', async () => {
      await prisma.server.deleteMany();
      bot.client.guilds.cache.clear();
      bot = await bot.restart();
      await bot.addedTo(b);
      expect(hellos()).toBe(1);
    });

    it('does not repeat it when he stopped before knowing whether it was posted', async () => {
      b.channel('general').failWith = new Error('connection lost');
      await bot.addedTo(b);
      expect(bot.errors.join()).toContain('connection lost');
      bot.errors.length = 0;
      b.channel('general').failWith = null;
      bot = await bot.restart();
      expect(hellos()).toBe(0);
    });

    it('greets the other servers when one of them fails', async () => {
      const c = newServer('Gamma');
      c.channel('general').failWith = new Error('connection lost');
      bot = await bot.restart(() => {
        bot.joins(c);
        bot.joins(b);
      });
      expect(hellos()).toBe(1);
      expect(bot.errors.join()).toContain('connection lost');
      bot.errors.length = 0;
    });
  });
});
