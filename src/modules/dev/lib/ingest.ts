import { Prisma } from '@prisma/client';
import { FairQueue } from '../../../core/fairQueue.js';
import { isModuleEnabled } from '../../../core/guildConfig.js';
import { scheduleJob } from '../../../core/scheduler.js';
import { LeftServer, saveWhileHere } from '../../../core/serverData.js';
import { prisma } from '../../../db.js';
import dev from '../index.js';
import { feedChannel } from './feeds.js';
import { MAX_TITLE, clip } from './text.js';
import { NOTIFY_KINDS, type NormalizedEvent } from './types.js';

export const NOTIFY_JOB = 'dev.notify';

export interface NotifyPayload {
  feedEventId: number;
  channelId: string;
  /**
   * Its event's details were made safe to show as Markdown when they were saved.
   * Jobs queued before lobo did that don't have it.
   */
  detailIsSafe?: true;
}

export interface Delivery {
  /** "<source>:<header id>". Each event is stored as "<id>#<index>". */
  id: string;
  /** The server whose webhook it came to. No other server gets it. */
  guildId: string;
  bodyHash: string;
}

export interface IngestResult {
  duplicate: boolean;
  stored: number;
  queued: number;
}

// Deliveries are ingested one at a time, so each one sees the events stored before it. "Back to green"
// depends on that, and so does ignoring repeats.
const queue = new FairQueue(1);

/** Each one is kept in memory while it waits, so a line can't get longer than this. */
const MAX_WAITING = 300;

/** Too many of a server's deliveries are waiting already. */
export class LineTooLong extends Error {}

/** Stores the events its server follows and queues their posts, all or nothing. */
export async function ingest(delivery: Delivery, events: NormalizedEvent[]): Promise<IngestResult> {
  if (events.length === 0) return { duplicate: false, stored: 0, queued: 0 };
  if (queue.waiting(delivery.guildId) >= MAX_WAITING) throw new LineTooLong();
  return queue.add(delivery.guildId, () => ingestNow(delivery, events, new Date()));
}

const WORKFLOW_KINDS = ['workflow.failed', 'workflow.succeeded', 'workflow.fixed'];

/** A success right after a failure on the same workflow and branch becomes a "back to green" post. */
async function promoteFix(guildId: string, e: NormalizedEvent): Promise<NormalizedEvent> {
  if (e.kind !== 'workflow.succeeded' || !e.stream) return e;
  const last = await prisma.feedEvent.findFirst({
    where: { guildId, source: e.source, key: e.key, stream: e.stream, kind: { in: WORKFLOW_KINDS } },
    orderBy: { id: 'desc' },
  });
  if (last?.kind !== 'workflow.failed') return e;
  return { ...e, kind: 'workflow.fixed', title: e.title.replace(/ passed$/, ' is passing again') };
}

interface Incoming {
  deliveryId: string;
  event: NormalizedEvent;
  /** Null when it's stored but not posted. */
  channelId: string | null;
}

const MAX_NAME = 200;
const MAX_STREAM = 500;
const MAX_URL = 2_048;

/**
 * Cuts an event down to what lobo can show, so one server can't fill the database with huge payloads.
 * Its details already fit. Cutting them here could leave half a link.
 */
function trimmed(e: NormalizedEvent): NormalizedEvent {
  return {
    ...e,
    actor: e.actor && clip(e.actor, MAX_NAME),
    actorName: e.actorName && clip(e.actorName, MAX_NAME),
    title: clip(e.title, MAX_TITLE),
    url: e.url && e.url.length <= MAX_URL ? e.url : null,
    stream: e.stream && clip(e.stream, MAX_STREAM),
  };
}

/** What to store for its server, which is only what that server follows. */
async function incomingFor({ id, guildId }: Delivery, events: NormalizedEvent[]): Promise<Incoming[]> {
  const incoming: Incoming[] = [];
  for (const [i, e] of events.map(trimmed).entries()) {
    const channelId = await feedChannel(guildId, e.source, e.key);
    if (channelId === null) continue;
    const event = await promoteFix(guildId, e);
    const posts = NOTIFY_KINDS.has(event.kind) && (await isModuleEnabled(guildId, dev));
    incoming.push({ deliveryId: `${id}#${i}`, event, channelId: posts ? channelId : null });
  }
  return incoming;
}

/** Whether its server already has this delivery, by its id or by the exact same body. */
async function alreadyStored({ guildId, bodyHash }: Delivery, incoming: Incoming[]): Promise<boolean> {
  const deliveryId = { in: incoming.map((e) => e.deliveryId) };
  return (await prisma.feedEvent.findFirst({ where: { guildId, OR: [{ deliveryId }, { bodyHash }] }, select: { id: true } })) !== null;
}

async function ingestNow(delivery: Delivery, events: NormalizedEvent[], now: Date): Promise<IngestResult> {
  const { guildId, bodyHash } = delivery;
  // Everything is read before the transaction: there is one connection, and a transaction holds it.
  const incoming = await incomingFor(delivery, events);
  if (incoming.length === 0) return { duplicate: false, stored: 0, queued: 0 };
  if (await alreadyStored(delivery, incoming)) return { duplicate: true, stored: 0, queued: 0 };

  try {
    return await saveWhileHere(guildId, async (tx) => {
      let queued = 0;
      for (const { deliveryId, event, channelId } of incoming) {
        const row = await tx.feedEvent.create({
          data: {
            guildId,
            deliveryId,
            bodyHash,
            source: event.source,
            kind: event.kind,
            key: event.key,
            actor: event.actor,
            actorName: event.actorName,
            title: event.title,
            url: event.url,
            detail: event.detail,
            count: event.count,
            stream: event.stream,
          },
        });
        if (!channelId) continue;
        const payload: NotifyPayload = { feedEventId: row.id, channelId, detailIsSafe: true };
        await scheduleJob(NOTIFY_JOB, now, payload, guildId, tx);
        queued++;
      }
      return { duplicate: false, stored: incoming.length, queued };
    });
  } catch (error) {
    if (error instanceof LeftServer) return { duplicate: false, stored: 0, queued: 0 };
    // Two copies of the same delivery raced past the check above.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return { duplicate: true, stored: 0, queued: 0 };
    }
    throw error;
  }
}
