import type { Client } from 'discord.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/db.js';
import { Scheduler, scheduleJob } from '../../src/core/scheduler.js';
import type { JobHandler } from '../../src/core/types.js';
import { resetDb } from '../db.js';
import { silentLog } from '../helpers.js';

const base = new Date('2026-01-01T00:00:00Z');
const secondsFrom = (s: number) => new Date(base.getTime() + s * 1000);
const client = { fake: 'client' } as unknown as Client;

describe('Scheduler', () => {
  beforeEach(resetDb);

  function make(handlers: JobHandler[], clock = { now: base }) {
    return new Scheduler({ handlers, log: silentLog(), maxAttempts: 2, now: () => clock.now, client });
  }

  it('runs due jobs with their payload and marks them done', async () => {
    const run = vi.fn(async () => {});
    const id = await scheduleJob('test.ping', secondsFrom(-1), { hello: 'world' }, 'g1');
    expect(await make([{ type: 'test.ping', run }]).tick()).toBe(1);
    expect(run).toHaveBeenCalledWith({ hello: 'world' }, { id, guildId: 'g1', client });
    expect((await prisma.job.findUniqueOrThrow({ where: { id } })).status).toBe('done');
  });

  it('leaves future jobs alone', async () => {
    const run = vi.fn(async () => {});
    await scheduleJob('test.ping', secondsFrom(60), null);
    expect(await make([{ type: 'test.ping', run }]).tick()).toBe(0);
    expect(run).not.toHaveBeenCalled();
  });

  it('retries with backoff, then fails after maxAttempts', async () => {
    const clock = { now: base };
    const flaky: JobHandler = {
      type: 'test.flaky',
      run: async () => {
        throw new Error('nope');
      },
    };
    const scheduler = make([flaky], clock);
    const id = await scheduleJob('test.flaky', secondsFrom(-1), null);

    await scheduler.tick();
    let row = await prisma.job.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: 'pending', attempts: 1, lastError: 'nope' });
    expect(row.runAt).toEqual(secondsFrom(60));

    expect(await scheduler.tick()).toBe(0);

    clock.now = secondsFrom(61);
    await scheduler.tick();
    row = await prisma.job.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: 'failed', attempts: 2 });
  });

  it('leaves due jobs with no registered handler pending, but still runs known-type jobs in the same tick', async () => {
    const run = vi.fn(async () => {});
    const orphanId = await scheduleJob('test.orphan', secondsFrom(-1), null);
    const knownId = await scheduleJob('test.ping', secondsFrom(-1), null);

    expect(await make([{ type: 'test.ping', run }]).tick()).toBe(1);

    const orphan = await prisma.job.findUniqueOrThrow({ where: { id: orphanId } });
    expect(orphan).toMatchObject({ status: 'pending', attempts: 0 });
    const known = await prisma.job.findUniqueOrThrow({ where: { id: knownId } });
    expect(known.status).toBe('done');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does no query and returns 0 when no handlers are registered', async () => {
    await scheduleJob('test.orphan', secondsFrom(-1), null);
    expect(await make([]).tick()).toBe(0);
  });

  it('times out a handler that never resolves, going through the retry path', async () => {
    const handler: JobHandler = {
      type: 'test.hang',
      run: () => new Promise(() => {}),
    };
    const scheduler = new Scheduler({ handlers: [handler], log: silentLog(), maxAttempts: 2, now: () => base, jobTimeoutMs: 20, client });
    const id = await scheduleJob('test.hang', secondsFrom(-1), null);

    await scheduler.tick();

    const row = await prisma.job.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: 'pending', attempts: 1 });
    expect(row.lastError).toMatch(/timed out/);
  });

  it('resets jobs left running by a crash', async () => {
    const id = await scheduleJob('test.ping', secondsFrom(-1), null);
    await prisma.job.update({ where: { id }, data: { status: 'running', attempts: 1 } });
    expect(await make([]).recoverStale()).toEqual({ requeued: 1, failed: 0 });
    expect((await prisma.job.findUniqueOrThrow({ where: { id } })).status).toBe('pending');
  });

  it('fails crashed jobs that already used every attempt instead of looping', async () => {
    const id = await scheduleJob('test.ping', secondsFrom(-1), null);
    await prisma.job.update({ where: { id }, data: { status: 'running', attempts: 2 } });
    expect(await make([]).recoverStale()).toEqual({ requeued: 0, failed: 1 });
    const row = await prisma.job.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('failed');
    expect(row.lastError).toMatch(/restart/);
  });

  it('schedules inside a caller transaction and rolls back with it', async () => {
    await prisma.$transaction(async (tx) => {
      await scheduleJob('test.ping', base, { a: 1 }, 'g1', tx);
    });
    expect(await prisma.job.count()).toBe(1);

    await expect(
      prisma.$transaction(async (tx) => {
        await scheduleJob('test.ping', base, { a: 2 }, 'g1', tx);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect(await prisma.job.count()).toBe(1);
  });

  it('rejects duplicate handler types', () => {
    const handler: JobHandler = { type: 'test.ping', run: async () => {} };
    expect(() => make([handler, handler])).toThrow(/Duplicate job handler/);
  });

  /** A handler whose jobs all start and then wait for `release`. */
  function gated() {
    const started: unknown[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const handler: JobHandler = {
      type: 'test.slow',
      run: async (payload) => {
        started.push(payload);
        await gate;
      },
    };
    return { handler, started, release: () => release() };
  }
  const statuses = async () => (await prisma.job.findMany({ orderBy: { id: 'asc' } })).map((j) => j.status);

  it("runs a job that comes due while another server's is still running, but not two of one server", async () => {
    const { handler, started, release } = gated();
    const scheduler = make([handler]);
    await scheduleJob('test.slow', secondsFrom(-2), 'first', 'g1');
    const first = scheduler.tick();
    await vi.waitFor(() => expect(started).toEqual(['first']));

    await scheduleJob('test.slow', secondsFrom(-1), 'same server', 'g1');
    await scheduleJob('test.slow', secondsFrom(-1), 'other server', 'g2');
    await scheduleJob('test.slow', secondsFrom(-1), 'no server');
    const second = scheduler.tick();
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(started).not.toContain('same server');

    release();
    expect([await first, await second]).toEqual([1, 2]);
    expect(await scheduler.tick()).toBe(1);
    expect(started.at(-1)).toBe('same server');
  });

  it('runs jobs of at most 10 servers at the same time, and gives the next free place to a server that had none', async () => {
    const started: string[] = [];
    const finish: (() => void)[] = [];
    const handler: JobHandler = {
      type: 'test.slow',
      run: (payload) =>
        new Promise((resolve) => {
          started.push(String(payload));
          finish.push(resolve);
        }),
    };
    for (let i = 0; i < 11; i++) for (const n of [1, 2]) await scheduleJob('test.slow', secondsFrom(-9 + n), `g${i} job ${n}`, `g${i}`);
    const run = make([handler]).tick();
    await vi.waitFor(() => expect(started).toHaveLength(10));
    const waiting = Array.from({ length: 11 }, (_, i) => `g${i} job 1`).find((name) => !started.includes(name))!;
    finish[0]!();
    await vi.waitFor(() => expect(started).toHaveLength(11));
    expect(started[10]).toBe(waiting);

    for (let i = 1; i < 22; i++) {
      await vi.waitFor(() => expect(finish.length).toBeGreaterThan(i));
      finish[i]!();
    }
    expect(await run).toBe(22);
  });

  const queries = async (count: number) => {
    for (let i = 0; i < count; i++) await prisma.job.count();
  };

  /** Starts lobo again and again, until a start survives everything that's due. Jobs with the payload 'crashes' crash it. */
  async function restartUntilStable() {
    const survived: unknown[] = [];
    for (let starts = 1; ; starts++) {
      let crash: () => void = () => {};
      const crashed = new Promise<'crashed'>((resolve) => (crash = () => resolve('crashed')));
      // A crash: nothing that was running ever ends, and the process that ran it is gone.
      let alive = true;
      const handler: JobHandler = {
        type: 'test.job',
        run: async (payload) => {
          // Counted in queries: the others have all started when one crashes, and are still running.
          await queries(payload === 'crashes' ? 50 : 100);
          if (payload === 'crashes') {
            alive = false;
            crash();
          }
          if (!alive) await new Promise(() => {});
          survived.push(payload);
        },
      };
      const scheduler = new Scheduler({ handlers: [handler], log: silentLog(), now: () => base, client });
      await scheduler.recoverStale();
      if ((await Promise.race([scheduler.tick(), crashed])) !== 'crashed') return { survived, starts };
      expect(starts).toBeLessThan(30);
    }
  }
  const unfinished = () => prisma.job.findMany({ where: { NOT: { status: 'done' } }, select: { id: true, status: true }, orderBy: { id: 'asc' } });

  it('blames only the job that keeps crashing lobo, not those of other servers that ran at the same time', async () => {
    const guilty = await scheduleJob('test.job', secondsFrom(-9), 'crashes', 'g0');
    for (let i = 1; i < 12; i++) await scheduleJob('test.job', secondsFrom(-9), i, `g${i}`);
    // One more failure and it's over for this one.
    await prisma.job.updateMany({ where: { guildId: 'g1' }, data: { attempts: 2 } });
    const { survived, starts } = await restartUntilStable();
    expect(survived.sort((x, y) => Number(x) - Number(y))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(await unfinished()).toEqual([{ id: guilty, status: 'failed' }]);
    // Once together with others, three times alone, and then it's left out.
    expect(starts).toBe(5);
  });

  it("doesn't let a server with several crashing jobs use up the attempts of another server's", async () => {
    const guilty = [];
    for (const n of [9, 8, 7]) guilty.push(await scheduleJob('test.job', secondsFrom(-n), 'crashes', 'g0'));
    await scheduleJob('test.job', secondsFrom(-1), 'fine', 'g1');
    expect((await restartUntilStable()).survived).toEqual(['fine']);
    expect(await unfinished()).toEqual(guilty.map((id) => ({ id, status: 'failed' })));
  });

  it('still runs interrupted jobs one by one when the database fails first', async () => {
    let atOnce = 0;
    let most = 0;
    const run = async () => {
      most = Math.max(most, ++atOnce);
      await queries(20);
      atOnce--;
    };
    for (const guildId of ['g1', 'g2', 'g3']) await scheduleJob('test.job', secondsFrom(-1), null, guildId);
    await prisma.job.updateMany({ data: { status: 'running', attempts: 1 } });
    const scheduler = make([{ type: 'test.job', run }]);
    await scheduler.recoverStale();
    await prisma.$executeRawUnsafe('ALTER TABLE "Job" RENAME TO "away"');
    try {
      await expect(scheduler.tick()).rejects.toThrow();
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "away" RENAME TO "Job"');
    }
    expect(await scheduler.tick()).toBe(3);
    expect(most).toBe(1);
  });

  it('leaves what is still waiting pending when it stops', async () => {
    const { handler, started, release } = gated();
    for (const n of [1, 2, 3]) await scheduleJob('test.slow', secondsFrom(-4 + n), n, 'g1');
    const scheduler = new Scheduler({ handlers: [handler], log: silentLog(), intervalMs: 10, client });
    scheduler.start();
    await vi.waitFor(() => expect(started).toEqual([1]));
    let stopped = false;
    const stopping = scheduler.stop().then(() => (stopped = true));
    expect(await statuses()).toEqual(['running', 'pending', 'pending']);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(started).toEqual([1]);
    expect(await statuses()).toEqual(['done', 'pending', 'pending']);
  });

  it('waits for an in-flight tick before stop resolves', async () => {
    let started = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler: JobHandler = {
      type: 'test.slow',
      run: async () => {
        started = true;
        await gate;
      },
    };
    const id = await scheduleJob('test.slow', secondsFrom(-1), null);
    const scheduler = new Scheduler({ handlers: [handler], log: silentLog(), intervalMs: 10, client });

    scheduler.start();
    await vi.waitFor(() => expect(started).toBe(true));

    const stopping = scheduler.stop();
    expect((await prisma.job.findUniqueOrThrow({ where: { id } })).status).toBe('running');

    release();
    await stopping;

    expect((await prisma.job.findUniqueOrThrow({ where: { id } })).status).toBe('done');
  });
});
