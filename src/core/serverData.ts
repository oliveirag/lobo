import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { UserError } from './errors.js';

/**
 * Every table with rows that belong to a server. All of them are deleted 30 days after it removed lobo. Tables that belong to
 * one of these, like the votes on a suggestion, go with it. A test compares this with the database, so a new table can't be
 * forgotten.
 */
export const SERVER_TABLES = [
  'Job',
  'GuildConfig',
  'ModuleChoice',
  'DevFeed',
  'FeedConnection',
  'FeedEvent',
  'DevSettings',
  'SdMember',
  'JiraConnection',
  'SdSettings',
  'SdDeadline',
  'SdStandup',
  'SdMeeting',
  'AiSettings',
  'ModCase',
  'ModNote',
  'ModSettings',
  'LogRoute',
  'LogIgnore',
  'AutomodRule',
  'AutomodSettings',
  'RolePanel',
  'ReactionRole',
  'AutoRole',
  'WelcomeSettings',
  'SuggestionSettings',
  'Suggestion',
  'Reminder',
  'Giveaway',
  'Server',
  'ServerRemoval',
] as const satisfies readonly Prisma.ModelName[];

/** The part of every table above that is the same. */
interface ServerTable {
  deleteMany(args: { where: { guildId: string } }): Promise<unknown>;
  groupBy(args: { by: ['guildId'] }): Promise<{ guildId: string | null }[]>;
}

function table(db: Prisma.TransactionClient, name: (typeof SERVER_TABLES)[number]): ServerTable {
  const key = (name[0]!.toLowerCase() + name.slice(1)) as Uncapitalize<typeof name>;
  return db[key] as unknown as ServerTable;
}

/** The ids of the servers that removed lobo and still have something saved. */
export async function removedServers(db: Prisma.TransactionClient = prisma): Promise<string[]> {
  return (await db.serverRemoval.findMany({ select: { guildId: true } })).map((r) => r.guildId);
}

/** Deletes everything a server has saved, all or nothing with the rest of the transaction. */
export async function deleteServerData(tx: Prisma.TransactionClient, guildId: string): Promise<void> {
  for (const name of SERVER_TABLES) await table(tx, name).deleteMany({ where: { guildId } });
}

/** The id of every server that has something saved. */
export async function serversWithData(): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const name of SERVER_TABLES) {
    for (const { guildId } of await table(prisma, name).groupBy({ by: ['guildId'] })) if (guildId) ids.add(guildId);
  }
  return ids;
}

/**
 * Runs `save` in a transaction, unless the server removed lobo. For anything that must not come back once it was deleted,
 * like a login that was still on its way.
 */
export function saveWhileHere<T>(guildId: string, save: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    if (await tx.serverRemoval.findUnique({ where: { guildId } })) throw new LeftServer();
    return save(tx);
  });
}

export class LeftServer extends UserError {
  constructor() {
    super("I'm not in that server anymore.");
  }
}
