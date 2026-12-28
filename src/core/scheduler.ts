import type { Prisma } from '@prisma/client';
import type { Client } from 'discord.js';
import { prisma } from '../db.js';
import type { Logger } from './log.js';
import type { JobHandler } from './types.js';

/** Pass `db` to schedule inside a caller's transaction. */
export async function scheduleJob(
  type: string,
  runAt: Date,
  payload: unknown,
  guildId?: string,
  db: Prisma.TransactionClient = prisma,
): Promise<number> {
  const row = await db.job.create({
    data: { type, runAt, payload: JSON.stringify(payload ?? null), guildId: guildId ?? null },
  });
  return row.id;
}

// Kept in the type, so what came due while lobo was out of a server is still known after a crash.
const MISSED = 'missed:';

/** Marks what came due while lobo was out of this server. See `missed` on JobHandler for what happens to it. */
export async function markMissed(guildId: string, db: Prisma.TransactionClient): Promise<void> {
  const due = { guildId, status: { in: ['pending', 'running'] }, runAt: { lte: new Date() }, NOT: { type: { startsWith: MISSED } } };
  for (const { type } of await db.job.groupBy({ by: ['type'], where: due })) {
    await db.job.updateMany({ where: { ...due, type }, data: { type: `${MISSED}${type}` } });
  }
}

export interface SchedulerOptions {
  handlers: JobHandler[];
  log: Logger;
  client: Client;
  /** The servers lobo is in right now. Jobs of any other server wait. Without this, only jobs of servers that removed him do. */
  serverIds?: () => Iterable<string>;
  intervalMs?: number;
  maxAttempts?: number;
  batchSize?: number;
  now?: () => Date;
  jobTimeoutMs?: number;
}

const RETRY_STEP_MS = 60_000;

export class Scheduler {
  private readonly handlers = new Map<string, JobHandler>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private current: Promise<number> | null = null;

  constructor(private readonly opts: SchedulerOptions) {
    for (const handler of opts.handlers) {
      if (this.handlers.has(handler.type)) throw new Error(`Duplicate job handler: ${handler.type}`);
      this.handlers.set(handler.type, handler);
    }
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /**
   * Jobs marked running when the process died never finished. Re-queue them, unless they already
   * used every attempt (a job that keeps crashing the process would otherwise loop forever).
   */
  async recoverStale(): Promise<{ requeued: number; failed: number }> {
    const failed = await prisma.job.updateMany({
      where: { status: 'running', attempts: { gte: this.opts.maxAttempts ?? 3 } },
      data: { status: 'failed', lastError: 'Interrupted by a restart too many times' },
    });
    const requeued = await prisma.job.updateMany({ where: { status: 'running' }, data: { status: 'pending' } });
    return { requeued: requeued.count, failed: failed.count };
  }

  /** Runs due jobs once. Returns how many were attempted. */
  async tick(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    try {
      const registeredTypes = [...this.handlers.keys()].flatMap((type) => [type, `${MISSED}${type}`]);
      if (registeredTypes.length === 0) return 0;
      const removed = (await prisma.serverRemoval.findMany({ select: { guildId: true } })).map((r) => r.guildId);
      const here = this.opts.serverIds && { in: [...this.opts.serverIds()] };
      const due = await prisma.job.findMany({
        where: {
          status: 'pending',
          runAt: { lte: this.now() },
          type: { in: registeredTypes },
          OR: [{ guildId: null }, { guildId: { notIn: removed, ...here } }],
        },
        orderBy: { runAt: 'asc' },
        take: this.opts.batchSize ?? 50,
      });
      let attempted = 0;
      for (const job of due) {
        // The jobs before this one can take minutes, and the server may have removed lobo since.
        if (job.guildId && this.opts.serverIds && ![...this.opts.serverIds()].includes(job.guildId)) continue;
        const claimed = await prisma.job.updateMany({
          where: { id: job.id, type: job.type, status: 'pending' },
          data: { status: 'running', attempts: { increment: 1 } },
        });
        if (claimed.count === 0) continue;
        await this.execute(job.id, job.type, job.payload, job.guildId, job.attempts + 1);
        attempted++;
      }
      return attempted;
    } finally {
      this.ticking = false;
    }
  }

  private async execute(id: number, type: string, payload: string, guildId: string | null, attempts: number) {
    const missed = type.startsWith(MISSED);
    const handler = this.handlers.get(missed ? type.slice(MISSED.length) : type);
    if (!handler) {
      // tick() only selects jobs whose type has a registered handler, so this shouldn't happen.
      this.opts.log.error(`job ${id}: no handler for ${type}`, new Error(`No handler for job type ${type}`));
      return;
    }
    const timeoutMs = this.opts.jobTimeoutMs ?? 60_000;
    let timer: NodeJS.Timeout | undefined;
    const run = async (): Promise<void> => {
      const job = { id, guildId, client: this.opts.client };
      if (!missed || handler.missed === 'run') await handler.run(JSON.parse(payload), job);
      else await handler.missed?.(JSON.parse(payload), job);
    };
    // Every update below allows for the row being gone: a removal deletes some jobs, maybe while they run.
    try {
      await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Job timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
      await prisma.job.updateMany({ where: { id }, data: { status: 'done' } });
    } catch (error) {
      const lastError = error instanceof Error ? error.message : String(error);
      if (attempts >= (this.opts.maxAttempts ?? 3)) {
        await prisma.job.updateMany({ where: { id }, data: { status: 'failed', lastError } });
        this.opts.log.error(`job ${id} (${type}) failed permanently`, error);
      } else {
        const runAt = new Date(this.now().getTime() + attempts * RETRY_STEP_MS);
        await prisma.job.updateMany({ where: { id }, data: { status: 'pending', lastError, runAt } });
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.current) return;
      const promise = this.tick().catch((error) => {
        this.opts.log.error('scheduler tick failed', error);
        return 0;
      });
      this.current = promise;
      void promise.finally(() => {
        this.current = null;
      });
    }, this.opts.intervalMs ?? 15_000);
  }

  /** Clears the interval, then waits for any in-flight tick so shutdown doesn't race it. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.current) await this.current.catch(() => {});
  }
}
