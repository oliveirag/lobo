import type { Job, Prisma } from '@prisma/client';
import type { Client } from 'discord.js';
import { prisma } from '../db.js';
import { FairQueue } from './fairQueue.js';
import type { Logger } from './log.js';
import { removedServers } from './serverData.js';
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
  /** The most jobs of one server that a run picks up. */
  batchSize?: number;
  now?: () => Date;
  jobTimeoutMs?: number;
}

const RETRY_STEP_MS = 60_000;
const OLDEST_FIRST = [{ runAt: 'asc' }, { id: 'asc' }] satisfies Prisma.JobOrderByWithRelationInput[];

/**
 * How many servers can have a job running at the same time. A job can take up to a minute, so with this many slow servers
 * the next one waits about a minute for its turn.
 */
const SERVERS_AT_ONCE = 10;

export class Scheduler {
  private readonly handlers = new Map<string, JobHandler>();
  private readonly queue = new FairQueue(SERVERS_AT_ONCE);
  private timer: NodeJS.Timeout | null = null;
  private pickingUp = false;
  private stopping = false;
  /** The jobs that were running when the process died, until they had their turn. */
  private interrupted: number[] = [];
  /** Runs that still have jobs waiting or running. */
  private readonly ticks = new Set<Promise<unknown>>();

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
   * Jobs marked running when the process died never finished, so they run again. The next run starts with them, one by one.
   * If a job was alone, the crash counts as its attempt, and after the last one it's failed: otherwise a job that keeps
   * crashing the process would do so forever. If several were running, any of them could be to blame, so it counts for none.
   */
  async recoverStale(): Promise<{ requeued: number; failed: number }> {
    const running = await prisma.job.findMany({ where: { status: 'running' }, select: { id: true } });
    this.interrupted = running.map((job) => job.id);
    if (running.length > 1) {
      const { count } = await prisma.job.updateMany({
        where: { status: 'running' },
        data: { status: 'pending', attempts: { decrement: 1 } },
      });
      return { requeued: count, failed: 0 };
    }
    const failed = await prisma.job.updateMany({
      where: { status: 'running', attempts: { gte: this.opts.maxAttempts ?? 3 } },
      data: { status: 'failed', lastError: 'Interrupted by a restart too many times' },
    });
    const requeued = await prisma.job.updateMany({ where: { status: 'running' }, data: { status: 'pending' } });
    return { requeued: requeued.count, failed: failed.count };
  }

  /**
   * Runs due jobs once. Returns how many were attempted. Another run can start before this one is done, and picks up the jobs
   * of servers that have none left from before.
   */
  async tick(): Promise<number> {
    if (this.pickingUp) return 0;
    this.pickingUp = true;
    let recovered: number;
    let attempts: Promise<boolean>[];
    try {
      recovered = await this.runInterrupted();
      attempts = await this.pickUp();
    } finally {
      this.pickingUp = false;
    }
    return recovered + (await Promise.all(attempts)).filter(Boolean).length;
  }

  /** Runs the jobs of `interrupted` one by one, before any other job starts. Returns how many were attempted. */
  private async runInterrupted(): Promise<number> {
    if (this.interrupted.length === 0) return 0;
    const where = { ...(await this.due()), id: { in: this.interrupted } };
    const jobs = await prisma.job.findMany({ where, orderBy: OLDEST_FIRST });
    this.interrupted = [];
    let attempted = 0;
    for (const job of jobs) {
      if (await this.attempt(job)) attempted++;
    }
    return attempted;
  }

  /** The jobs that can run now. */
  private async due(): Promise<Prisma.JobWhereInput> {
    const removed = await removedServers();
    const here = this.opts.serverIds && { in: [...this.opts.serverIds()] };
    return {
      status: 'pending',
      runAt: { lte: this.now() },
      type: { in: [...this.handlers.keys()].flatMap((type) => [type, `${MISSED}${type}`]) },
      OR: [{ guildId: null }, { guildId: { notIn: removed, ...here } }],
    };
  }

  /** Puts the oldest due jobs of each server in its line. */
  private async pickUp(): Promise<Promise<boolean>[]> {
    if (this.handlers.size === 0) return [];
    const due = await this.due();
    const attempts: Promise<boolean>[] = [];
    for (const { guildId } of await prisma.job.groupBy({ by: ['guildId'], where: due })) {
      if (!this.queue.isIdle(guildId)) continue;
      try {
        const jobs = await prisma.job.findMany({
          where: { ...due, guildId },
          orderBy: OLDEST_FIRST,
          take: this.opts.batchSize ?? 50,
        });
        attempts.push(...jobs.map((job) => this.queue.add(guildId, () => this.attempt(job))));
      } catch (error) {
        this.opts.log.error(`picking up the jobs of server ${guildId} failed`, error);
      }
    }
    return attempts;
  }

  /** Runs a job when its turn comes, unless it can't run anymore. Returns whether it did. */
  private async attempt(job: Job): Promise<boolean> {
    if (this.stopping) return false;
    // The jobs before this one can take minutes, and the server may have removed lobo since.
    if (job.guildId && this.opts.serverIds && ![...this.opts.serverIds()].includes(job.guildId)) return false;
    try {
      const claimed = await prisma.job.updateMany({
        where: { id: job.id, type: job.type, status: 'pending' },
        data: { status: 'running', attempts: { increment: 1 } },
      });
      if (claimed.count === 0) return false;
      await this.execute(job.id, job.type, job.payload, job.guildId, job.attempts + 1);
      return true;
    } catch (error) {
      this.opts.log.error(`job ${job.id} (${job.type}) could not be updated`, error);
      return false;
    }
  }

  private async execute(id: number, type: string, payload: string, guildId: string | null, attempts: number) {
    const missed = type.startsWith(MISSED);
    const handler = this.handlers.get(missed ? type.slice(MISSED.length) : type);
    if (!handler) {
      // due() only selects jobs whose type has a registered handler, so this shouldn't happen.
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
      const tick = this.tick().catch((error) => this.opts.log.error('scheduler tick failed', error));
      this.ticks.add(tick);
      void tick.finally(() => this.ticks.delete(tick));
    }, this.opts.intervalMs ?? 15_000);
  }

  /** Clears the interval, then waits for the jobs that are running, so shutdown doesn't race them. The rest stay pending. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.all(this.ticks);
  }
}
