import type { Client } from 'discord.js';
import { log } from '../../../core/log.js';
import { cleanUp } from './cleanup.js';
import { greetNewServers } from './hello.js';
import { deleteOldServers, noteMissedRemovals, noteUnknownServers } from './removal.js';

type Step = { what: string; run: (client: Client) => Promise<void> };

const steps: Step[] = [
  { what: 'catching up on joins', run: (client) => greetNewServers(client, client.guilds.cache.values()) },
  { what: 'looking for missed removals', run: noteMissedRemovals },
  { what: 'deleting the data of servers that removed lobo', run: deleteOldServers },
];

/** Catches up on joins and removals, then cleans up. Each step runs even if one before it failed, and the next check tries again. */
export async function checkServers(client: Client, atStart = false): Promise<void> {
  const unknown: Step = { what: 'looking for servers without a record', run: noteUnknownServers };
  // Last, because it can take a while when there is a lot to delete.
  const cleaning: Step = { what: 'deleting old events and finished jobs', run: cleanUp };
  for (const { what, run } of [...steps, ...(atStart ? [unknown] : []), cleaning]) {
    try {
      await run(client);
    } catch (error) {
      log.error(`${what} failed`, error);
    }
  }
}
