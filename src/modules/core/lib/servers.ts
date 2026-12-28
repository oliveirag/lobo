import type { Client } from 'discord.js';
import { log } from '../../../core/log.js';
import { greetNewServers } from './hello.js';
import { deleteOldServers, noteMissedRemovals, reportUnknownServers } from './removal.js';

type Step = { what: string; run: (client: Client) => Promise<void> };

const steps: Step[] = [
  { what: 'catching up on joins', run: (client) => greetNewServers(client, client.guilds.cache.values()) },
  { what: 'looking for missed removals', run: noteMissedRemovals },
  { what: 'deleting the data of servers that removed lobo', run: deleteOldServers },
];

/** Catches up on joins and removals. Each step runs even if one before it failed, and the next check tries again. */
export async function checkServers(client: Client, atStart = false): Promise<void> {
  const report: Step = { what: 'looking for servers without a record', run: reportUnknownServers };
  for (const { what, run } of atStart ? [...steps, report] : steps) {
    try {
      await run(client);
    } catch (error) {
      log.error(`${what} failed`, error);
    }
  }
}
