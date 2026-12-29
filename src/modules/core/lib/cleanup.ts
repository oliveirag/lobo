import type { Client } from 'discord.js';
import { prisma } from '../../../db.js';

const DAY_MS = 86_400_000;
/** The longest period `/progress` can show. It starts exactly this long ago, so nothing it counts is ever older. */
const KEEP_EVENTS_MS = 120 * DAY_MS;
const KEEP_FINISHED_JOBS_MS = 7 * DAY_MS;

/** Small enough that everything else waits only a moment for one. */
const BATCH = 500;
const PAUSE_MS = 20;

/** Deletes batch by batch, so commands and webhooks get their turn in between. Cut off halfway, the next check does the rest. */
async function inBatches(deleteSome: (limit: number) => Promise<{ count: number }>): Promise<void> {
  while ((await deleteSome(BATCH)).count === BATCH) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
}

let cleaning = false;

/**
 * Deletes feed events nothing shows anymore and jobs that finished a while ago. The events of a server that removed lobo stay,
 * because all of its data goes together, after 30 days. Its waiting jobs stay too: only finished ones go.
 */
export async function cleanUp(client: Client): Promise<void> {
  // Checks can overlap, and a second one would only take turns away from everything else.
  if (cleaning) return;
  cleaning = true;
  try {
    const oldEvents = { lt: new Date(Date.now() - KEEP_EVENTS_MS) };
    for (const guildId of [...client.guilds.cache.keys()]) {
      await inBatches((limit) => prisma.feedEvent.deleteMany({ where: { guildId, createdAt: oldEvents }, limit }));
    }
    // When a job last came due. That's also about when it finished, unless it had to wait for lobo to come back.
    const oldRuns = { lt: new Date(Date.now() - KEEP_FINISHED_JOBS_MS) };
    await inBatches((limit) => prisma.job.deleteMany({ where: { status: { in: ['done', 'failed'] }, runAt: oldRuns }, limit }));
  } finally {
    cleaning = false;
  }
}
