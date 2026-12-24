import { Prisma } from '@prisma/client';
import { isModuleEnabled } from '../../../core/guildConfig.js';
import { scheduleJob } from '../../../core/scheduler.js';
import { prisma } from '../../../db.js';
import dev from '../index.js';
import { feedTargets } from './feeds.js';
import { MAX_DETAIL, MAX_TITLE, clip } from './text.js';
import { NOTIFY_KINDS, type NormalizedEvent } from './types.js';

export const NOTIFY_JOB = 'dev.notify';

export interface NotifyPayload {
  feedEventId: number;
  channelId: string;
}

export interface Delivery {
  /** "<source>:<header id>". Each event is stored as "<id>#<index>". */
  id: string;
  /** Set when the request came to this server's own webhook, so no other server gets it. */
  guildId?: string;
  bodyHash?: string;
}

export interface IngestResult {
  duplicate: boolean;
  stored: number;
  queued: number;
}

// Deliveries are ingested one at a time, so each one sees the events stored before it. "Back to green"
// depends on that, and so does ignoring repeats.
let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

/** Stores a delivery's events for each server that follows them and queues their posts, all or nothing. */
export function ingest(delivery: Delivery, events: NormalizedEvent[], now = new Date()): Promise<IngestResult> {
  if (events.length === 0) return Promise.resolve({ duplicate: false, stored: 0, queued: 0 });
  return serialized(() => ingestNow(delivery, events, now));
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
  guildId: string;
  deliveryId: string;
  event: NormalizedEvent;
  /** Null when it's stored but not posted. */
  channelId: string | null;
}

const MAX_NAME = 200;
const MAX_STREAM = 500;
const MAX_URL = 2_048;

/** Cuts an event down to what lobo can show, so one server can't fill the database with huge payloads. */
function trimmed(e: NormalizedEvent): NormalizedEvent {
  return {
    ...e,
    actor: e.actor && clip(e.actor, MAX_NAME),
    actorName: e.actorName && clip(e.actorName, MAX_NAME),
    title: clip(e.title, MAX_TITLE),
    url: e.url && e.url.length <= MAX_URL ? e.url : null,
    detail: e.detail && clip(e.detail, MAX_DETAIL),
    stream: e.stream && clip(e.stream, MAX_STREAM),
  };
}

/** One entry per event and server that follows it. */
async function forFollowers(delivery: Delivery, events: NormalizedEvent[]): Promise<Incoming[]> {
  const incoming: Incoming[] = [];
  for (const [i, e] of events.map(trimmed).entries()) {
    for (const { guildId, channelId } of await feedTargets(e.source, e.key, delivery.guildId)) {
      const event = await promoteFix(guildId, e);
      const posts = NOTIFY_KINDS.has(event.kind) && (await isModuleEnabled(guildId, dev));
      incoming.push({ guildId, deliveryId: `${delivery.id}#${i}`, event, channelId: posts ? channelId : null });
    }
  }
  return incoming;
}

/** The servers that already have this delivery, by its id or by the exact same body. */
async function alreadyStored(delivery: Delivery, incoming: Incoming[]): Promise<Set<string>> {
  const rows = await prisma.feedEvent.findMany({
    where: {
      guildId: { in: incoming.map((e) => e.guildId) },
      OR: [
        { deliveryId: { in: incoming.map((e) => e.deliveryId) } },
        ...(delivery.bodyHash ? [{ bodyHash: delivery.bodyHash }] : []),
      ],
    },
    select: { guildId: true },
  });
  return new Set(rows.map((row) => row.guildId));
}

async function ingestNow(delivery: Delivery, events: NormalizedEvent[], now: Date): Promise<IngestResult> {
  // Everything is read before the transaction: there is one connection, and a transaction holds it.
  const incoming = await forFollowers(delivery, events);
  const done = await alreadyStored(delivery, incoming);
  const fresh = incoming.filter((e) => !done.has(e.guildId));
  if (fresh.length === 0) return { duplicate: incoming.length > 0, stored: 0, queued: 0 };

  try {
    return await prisma.$transaction(async (tx) => {
      let queued = 0;
      for (const { guildId, deliveryId, event, channelId } of fresh) {
        const row = await tx.feedEvent.create({
          data: {
            guildId,
            deliveryId,
            bodyHash: delivery.bodyHash,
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
        const payload: NotifyPayload = { feedEventId: row.id, channelId };
        await scheduleJob(NOTIFY_JOB, now, payload, guildId, tx);
        queued++;
      }
      return { duplicate: false, stored: fresh.length, queued };
    });
  } catch (error) {
    // Two copies of the same delivery raced past the check above.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return { duplicate: true, stored: 0, queued: 0 };
    }
    throw error;
  }
}
