import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../../src/db.js';
import { startBot, type TestBot } from '../../bot.js';
import type { FakeMember, FakeMessage, FakeRole, FakeServer } from '../../discord.js';

/** A server with a manager, a message to react to, and a role to hand out. */
interface Side {
  server: FakeServer;
  manager: FakeMember;
  post: FakeMessage;
  blue: FakeRole;
}

describe('reaction roles', () => {
  let bot: TestBot;
  let a: Side;
  let b: Side;

  const side = (name: string): Side => {
    const server = bot.server(name);
    const manager = server.member(`${name}-manager`, { permissions: PermissionFlagsBits.ManageRoles, rank: 50 });
    return { server, manager, post: server.channel('roles').post(manager, 'Pick a color'), blue: server.role('Blue') };
  };
  const add = (by: Side, link: string, role = by.blue) =>
    bot.command(by.manager, 'reactionrole add', { message: link, emoji: '🔵', role });
  const remove = (by: Side, link: string) => bot.command(by.manager, 'reactionrole remove', { message: link, emoji: '🔵' });

  /** A link to `target`'s message, edited to claim it's in `by`'s server. */
  const edited = (by: Side, target: Side) => target.post.url.replace(target.server.id, by.server.id);

  beforeEach(async () => {
    bot = await startBot();
    a = side('Alpha');
    b = side('Beta');
  });
  afterEach(() => bot.stop());

  it('gives and takes the role within a server', async () => {
    const ana = a.server.member('ana');
    expect((await add(a, a.post.url)).text).toContain('gives');
    expect(a.post.loboReactions).toEqual(['🔵']);

    await bot.react(ana, a.post, '🔵');
    expect(ana.roleNames).toEqual(['Blue']);
    await bot.unreact(ana, a.post, '🔵');
    expect(ana.roleNames).toEqual([]);

    expect((await remove(a, a.post.url)).text).toContain('Removed');
    await bot.react(ana, a.post, '🔵');
    expect(ana.roleNames).toEqual([]);
  });

  it('works with a custom emoji', async () => {
    const ana = a.server.member('ana');
    const emoji = '<:husky:123456789012345678>';
    await bot.command(a.manager, 'reactionrole add', { message: a.post.url, emoji, role: a.blue });
    await bot.react(ana, a.post, emoji);
    expect(ana.roleNames).toEqual(['Blue']);
  });

  it("won't add one to another server's message", async () => {
    const reply = await add(a, edited(a, b));
    expect(reply.text).toContain("I can't see that channel.");
    expect(b.post.loboReactions).toEqual([]);

    // Its own channel, but the other server's message.
    const mixed = `https://discord.com/channels/${a.server.id}/${a.post.channelId}/${b.post.id}`;
    expect((await add(a, mixed)).text).toContain("I can't find that message.");
    expect(b.post.loboReactions).toEqual([]);
    expect((await bot.command(a.manager, 'reactionrole list')).text).toContain('None yet.');
  });

  it("won't remove another server's", async () => {
    await add(b, b.post.url);
    const ben = b.server.member('ben');

    expect((await remove(a, edited(a, b))).text).toContain("isn't mapped");
    await bot.react(ben, b.post, '🔵');
    expect(ben.roleNames).toEqual(['Blue']);
  });

  // Rows like this could be saved before links were checked: Alpha's role on Beta's message.
  const leftover = () =>
    prisma.reactionRole.create({
      data: {
        guildId: a.server.id,
        channelId: b.post.channelId,
        messageId: b.post.id,
        emoji: '🔵',
        roleId: a.blue.id,
      },
    });

  it("doesn't hand out a role for reacting in another server", async () => {
    await leftover();
    const inB = b.server.member('sam');
    const inA = a.server.member(inB.user);

    await bot.react(inB, b.post, '🔵');
    expect(inA.roleNames).toEqual([]);
    expect(inB.roleNames).toEqual([]);
  });

  it('lets the right server take over a mapping another server left on its message', async () => {
    await leftover();
    await add(b, b.post.url);
    const ben = b.server.member('ben');

    await bot.react(ben, b.post, '🔵');
    expect(ben.roleNames).toEqual(['Blue']);
    expect((await bot.command(a.manager, 'reactionrole list')).text).toContain('None yet.');
  });
});
