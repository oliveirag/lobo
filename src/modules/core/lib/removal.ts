import type { Prisma } from '@prisma/client';
import { RESTJSONErrorCodes, type Client } from 'discord.js';
import { forgetModuleChoices } from '../../../core/guildConfig.js';
import { log } from '../../../core/log.js';
import { deleteServerData, removedServers, serversWithData } from '../../../core/serverData.js';
import { prisma } from '../../../db.js';
import { forgetMessages } from '../../automod/lib/check.js';
import { forgetAutomod } from '../../automod/lib/settings.js';
import { NOTIFY_JOB } from '../../dev/lib/ingest.js';
import { forgetRoutes } from '../../logs/lib/routes.js';
import { dropSignIns } from '../../team/lib/jiraSignIn.js';

/** How long a server's data stays after it removed lobo, in case it adds him back. */
const KEEP_MS = 30 * 24 * 60 * 60_000;
/** Prisma's own limit is 5 seconds, which a server with a lot of saved events could need. */
const DELETE_TIMEOUT_MS = 60_000;

/** What is only in memory: recent messages for automod, and copies of saved settings. */
function forgetServer(guildId: string): void {
  forgetMessages(guildId);
  forgetModuleChoices(guildId);
  forgetAutomod(guildId);
  forgetRoutes(guildId);
}

/**
 * Ends a server's access to GitHub and Jira, unfinished sign-ins included. Posts still waiting go too: nobody wants old news
 * when they reconnect.
 */
export async function disconnect(tx: Prisma.TransactionClient, guildId: string): Promise<void> {
  dropSignIns(guildId);
  await tx.feedConnection.deleteMany({ where: { guildId } });
  await tx.jiraConnection.deleteMany({ where: { guildId } });
  await tx.job.deleteMany({ where: { guildId, type: NOTIFY_JOB } });
}

/** Deletes a server's logins and starts the 30 days until everything else goes. */
export async function noteRemoval(client: Client, guildId: string): Promise<void> {
  forgetServer(guildId);
  await prisma.$transaction(async (tx) => {
    // Added back in the meantime. noteJoins takes care of it, because the join is newer.
    if (client.guilds.cache.has(guildId)) return;
    await disconnect(tx, guildId);
    await tx.serverRemoval.upsert({ where: { guildId }, create: { guildId, removedAt: new Date() }, update: {} });
  });
}

/** What Discord answers about a server lobo isn't in. */
const NOT_IN_IT = new Set<unknown>([RESTJSONErrorCodes.UnknownGuild, RESTJSONErrorCodes.MissingAccess]);

/** Asks Discord, not discord.js. True only for a clear answer: anything else, like an outage, is no reason to delete. */
async function isGone(client: Client, guildId: string): Promise<boolean> {
  try {
    await client.guilds.fetch({ guild: guildId, force: true, cache: false });
    return false;
  } catch (error) {
    if (NOT_IN_IT.has((error as { code?: unknown }).code)) return true;
    log.warn(`couldn't check whether lobo is still in server ${guildId}`, error);
    return false;
  }
}

const PAGE = 200;

/** The ids of every server Discord says lobo is in. */
async function currentServers(client: Client): Promise<Set<string>> {
  const ids = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const page = [...(await client.guilds.fetch({ limit: PAGE, ...(after ? { after } : {}) })).keys()];
    for (const id of page) ids.add(id);
    if (page.length < PAGE) return ids;
    after = page.reduce((x, y) => (BigInt(x) > BigInt(y) ? x : y));
  }
}

/** Servers that discord.js still lists but Discord doesn't. It misses a removal that happens while it reconnects. */
async function staleServers(client: Client): Promise<string[]> {
  const listed = client.guilds.cache.filter((g) => g.available);
  if (listed.size === 0) return [];
  const current = await currentServers(client);
  return [...listed.keys()].filter((id) => !current.has(id));
}

/**
 * Makes discord.js forget a server, channels included, as it does when it hears about a removal. Otherwise it would ignore
 * being added back, or keep checking permissions with the old roles.
 */
function dropServer(client: Client, guildId: string): void {
  const channels = client.guilds.cache.get(guildId)?.channels.cache;
  for (const id of channels?.keys() ?? []) client.channels.cache.delete(id);
  client.guilds.cache.delete(guildId);
}

/**
 * When lobo connects again, Discord names every server he's in, also the ones in an outage. discord.js would list one that
 * was in an outage and isn't named anymore as in an outage forever, so forget it. The next check asks about it.
 */
export function dropUnnamed(client: Client, named: ReadonlySet<string>): void {
  for (const guild of [...client.guilds.cache.values()]) {
    if (!guild.available && !named.has(guild.id)) dropServer(client, guild.id);
  }
}

/** Finds the servers that removed lobo without him hearing about it. */
export async function noteMissedRemovals(client: Client): Promise<void> {
  const noted = new Set(await removedServers());
  const saved = (await prisma.server.findMany({ select: { guildId: true } })).map((s) => s.guildId);
  const missing = saved.filter((id) => !noted.has(id) && !client.guilds.cache.has(id));
  const stale = await staleServers(client).catch((error) => {
    log.warn("couldn't get the list of servers lobo is in", error);
    return [] as string[];
  });
  for (const guildId of [...missing, ...stale]) {
    if (!(await isGone(client, guildId))) continue;
    if (stale.includes(guildId)) dropServer(client, guildId);
    log.info(`noticed a removal from server ${guildId}`);
    await noteRemoval(client, guildId);
  }
}

/** Deletes what is left of servers that removed lobo 30 days ago and didn't add him back. */
export async function deleteOldServers(client: Client): Promise<void> {
  const old = { lte: new Date(Date.now() - KEEP_MS) };
  for (const { guildId } of await prisma.serverRemoval.findMany({ where: { removedAt: old } })) {
    // Asked again, because this can't be undone.
    if (client.guilds.cache.has(guildId) || !(await isGone(client, guildId))) continue;
    try {
      const deleted = await prisma.$transaction(
        async (tx) => {
          // Added back since the check above.
          if (client.guilds.cache.has(guildId)) return false;
          if (!(await tx.serverRemoval.findFirst({ where: { guildId, removedAt: old } }))) return false;
          await deleteServerData(tx, guildId);
          return true;
        },
        { timeout: DELETE_TIMEOUT_MS },
      );
      if (!deleted) continue;
      forgetServer(guildId);
      log.info(`deleted the data of server ${guildId}, which removed lobo over 30 days ago`);
    } catch (error) {
      log.error(`deleting the data of server ${guildId} failed`, error);
    }
  }
}

/**
 * Finds servers that have data but that lobo has no record of, because they removed him before he wrote down where he is.
 * From here on they count as removed just now.
 */
export async function noteUnknownServers(client: Client): Promise<void> {
  const joined = (await prisma.server.findMany({ select: { guildId: true } })).map((s) => s.guildId);
  const known = new Set([...joined, ...(await removedServers())]);
  for (const guildId of await serversWithData()) {
    if (known.has(guildId) || client.guilds.cache.has(guildId) || !(await isGone(client, guildId))) continue;
    log.info(`server ${guildId} removed lobo before he kept a record, so its data goes in 30 days`);
    await noteRemoval(client, guildId);
  }
}
