import { ChannelType, PermissionFlagsBits, type Client, type Guild, type TextChannel } from 'discord.js';
import { log } from '../../../core/log.js';
import { isPermanent } from '../../../core/post.js';
import { markMissed } from '../../../core/scheduler.js';
import { removedServers } from '../../../core/serverData.js';
import { prisma } from '../../../db.js';
import { disconnect } from './removal.js';

const HELLO = [
  "Woof! I'm lobo, a husky. Thanks for having me.",
  'Tag me to chat, or use `/help` to see my commands. Games, reminders, polls and moderation already work.',
  "If you have Manage Server, run `/setup` to choose what's on and where I post.",
].join('\n');

/** The system channel, then every text channel in the order people see them. Channels without a category come first. */
function helloChannels(guild: Guild): TextChannel[] {
  const place = (c: TextChannel): number => c.parent?.rawPosition ?? -1;
  const channels = [...guild.channels.cache.values()]
    .filter((c): c is TextChannel => c.type === ChannelType.GuildText)
    .sort((x, y) => place(x) - place(y) || x.rawPosition - y.rawPosition);
  const system = guild.systemChannel;
  return (system ? [system, ...channels.filter((c) => c.id !== system.id)] : channels).filter((c) =>
    c.permissionsFor(guild.client.user)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]),
  );
}

async function sayHello(guild: Guild): Promise<void> {
  for (const channel of helloChannels(guild)) {
    try {
      await channel.send({ content: HELLO, allowedMentions: { parse: [] } });
      return;
    } catch (error) {
      if (!isPermanent(error)) throw error;
    }
  }
  log.info(`hello: can't talk anywhere in server ${guild.id}`);
}

/** Joined longer ago than this without a hello: too late to be anything but odd. */
const LATE_MS = 24 * 60 * 60_000;

/** Discord doesn't say it during an outage. */
const joinTime = (guild: Guild): Date | null => (guild.available && guild.joinedTimestamp ? guild.joinedAt : null);

/**
 * Writes down where lobo is and returns the servers that are new to him. Discord sends the same event for a join, a
 * restart and the end of an outage, or a different one for a join while reconnecting, so only the time he joined tells.
 * Saved before the hello is posted: lobo stopping in between loses a hello, but never repeats one.
 */
function noteJoins(client: Client, guilds: Iterable<Guild>, joined?: Guild): Promise<Guild[]> {
  return prisma.$transaction(async (tx) => {
    const saved = new Map((await tx.server.findMany()).map((s) => [s.guildId, s.joinedAt]));
    if (saved.size === 0) {
      // The first start with this table. He was in all of these before, even if Discord can't say since when yet.
      const before = [...client.guilds.cache.values()].filter((g) => g.id !== joined?.id);
      const data = before.map((g) => ({ guildId: g.id, joinedAt: joinTime(g) ?? new Date() }));
      await tx.server.createMany({ data });
      for (const { guildId, joinedAt } of data) saved.set(guildId, joinedAt);
    }
    const removed = new Set(await removedServers(tx));
    const fresh: Guild[] = [];
    // Copied, because discord.js changes its list whenever a server comes or goes.
    for (const guild of [...guilds]) {
      const known = saved.get(guild.id);
      const joinedAt = joinTime(guild);
      // He's back, or never left. Even if it's noticed late, nothing gets deleted anymore.
      if (removed.has(guild.id)) {
        await tx.serverRemoval.delete({ where: { guildId: guild.id } });
        await markMissed(guild.id, tx);
      }
      if (!joinedAt) {
        // Its join time comes when the outage ends. Until then, note that he hasn't dealt with any join there.
        if (guild.id === joined?.id && !known) await tx.server.create({ data: { guildId: guild.id, joinedAt: new Date(0) } });
        continue;
      }
      if (known && joinedAt <= known) continue;
      // Someone removed him and added him back, maybe while he was off. Being removed ends his access either way.
      if (known) await disconnect(tx, guild.id);
      await tx.server.upsert({ where: { guildId: guild.id }, create: { guildId: guild.id, joinedAt }, update: { joinedAt } });
      if (Date.now() - joinedAt.getTime() < LATE_MS) fresh.push(guild);
    }
    return fresh;
  });
}

/** Says hello in the servers lobo just joined. `joined` is the one Discord calls new, if it does. */
export async function greetNewServers(client: Client, guilds: Iterable<Guild>, joined?: Guild): Promise<void> {
  for (const guild of await noteJoins(client, guilds, joined)) {
    try {
      await sayHello(guild);
    } catch (error) {
      log.error(`hello: posting in server ${guild.id} failed`, error);
    }
  }
}
