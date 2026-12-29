import { beforeEach, describe, expect, it } from 'vitest';
import { setModuleEnabled } from '../../../src/core/guildConfig.js';
import { prisma } from '../../../src/db.js';
import { addFeed } from '../../../src/modules/dev/lib/feeds.js';
import { ingest } from '../../../src/modules/dev/lib/ingest.js';
import type { NormalizedEvent } from '../../../src/modules/dev/lib/types.js';
import { resetDb } from '../../db.js';

const event = (n: number): NormalizedEvent => ({
  source: 'jira',
  kind: 'issue.done',
  key: 'SD',
  actor: 'acc-1',
  actorName: 'Gui',
  title: `SD-${n} Thing`,
  url: null,
  detail: 'In Progress → Done',
  count: null,
  stream: null,
});

describe('ingest', () => {
  beforeEach(async () => {
    await resetDb();
    await setModuleEnabled('g1', 'dev', true);
  });

  it('survives a burst of concurrent deliveries while other writes run', async () => {
    await addFeed('g1', 'jira', 'SD', 'c1');
    const deliveries = Array.from({ length: 30 }, (_, i) => ingest({ id: `jira:burst-${i}`, guildId: 'g1', bodyHash: `hash-${i}` }, [event(i)]));
    const otherWrites = Array.from({ length: 20 }, () =>
      prisma.job.create({ data: { type: 'other.write', runAt: new Date(), payload: 'null' } }),
    );
    const results = await Promise.allSettled([...deliveries, ...otherWrites]);
    const failures = results.filter((r) => r.status === 'rejected');
    expect(failures.map((f) => String((f as PromiseRejectedResult).reason).slice(0, 120))).toEqual([]);
    expect(await prisma.feedEvent.count()).toBe(30);
    expect(await prisma.job.count({ where: { type: 'dev.notify' } })).toBe(30);
  }, 30_000);

  it('keeps at most 300 deliveries of one server waiting', async () => {
    await setModuleEnabled('g2', 'dev', true);
    for (const guildId of ['g1', 'g2']) await addFeed(guildId, 'jira', 'SD', 'c1');
    const send = (guildId: string, i: number) => ingest({ id: `jira:${i}`, guildId, bodyHash: `hash-${i}` }, [event(i)]);
    // The first one is taken right away and doesn't wait.
    const results = await Promise.allSettled([...Array.from({ length: 302 }, (_, i) => send('g1', i)), send('g2', 1)]);
    expect(results.map((r) => r.status).lastIndexOf('rejected')).toBe(301);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await prisma.feedEvent.count({ where: { guildId: 'g1' } })).toBe(301);
  }, 30_000);
});
