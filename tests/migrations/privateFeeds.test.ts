import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Container } from './container.js';

let container: Container;
beforeEach(() => {
  container = new Container('20261224190000_private_feeds');
});
afterEach(() => container.remove());

/** Alpha and Beta follow the same repo. Alpha and Gamma follow the same project. Nobody follows o/nobody. */
function seed(db: DatabaseSync) {
  db.exec(`
    INSERT INTO DevFeed (guildId, source, key, channelId) VALUES
      ('alpha', 'github', 'o/r', 'a1'), ('beta', 'github', 'o/r', 'b1'),
      ('alpha', 'jira', 'APP', 'a2'), ('gamma', 'jira', 'APP', 'c1'), ('gamma', 'github', 'o/quiet', 'c2');
    INSERT INTO DevEvent (id, deliveryId, source, kind, key, actor, actorName, title, url, detail, count, stream, createdAt) VALUES
      (11, 'github:one#0', 'github', 'push', 'o/r', 'gui', 'gui', '3 commits', 'https://x/1', 'By gui', 3, NULL, '2026-12-01 10:00:00'),
      (12, 'github:two#0', 'github', 'workflow.failed', 'o/r', 'ana', 'ana', 'CI #1 failed', NULL, NULL, NULL, 'CI@main', '2026-12-02 10:00:00'),
      (13, 'github:six#0', 'github', 'push', 'o/nobody', 'bob', 'bob', 'Nobody reads this', NULL, NULL, 9, NULL, '2026-12-03 10:00:00'),
      (14, 'jira:abc#0', 'jira', 'issue.done', 'APP', 'acc-1', 'Ana', 'APP-1 Login', NULL, 'Doing → Done', NULL, NULL, '2026-12-04 10:00:00'),
      (15, 'jira:abc#1', 'jira', 'issue.assigned', 'APP', 'acc-1', 'Ana', 'APP-1 Login', NULL, 'Unassigned', NULL, NULL, '2026-12-04 10:00:00');
    INSERT INTO Job (id, type, guildId, payload, runAt, status) VALUES
      (1, 'dev.notify', 'alpha', '{"eventId":12,"channelId":"a1"}', CURRENT_TIMESTAMP, 'pending'),
      (2, 'dev.notify', 'beta', '{"eventId":12,"channelId":"b1"}', CURRENT_TIMESTAMP, 'running'),
      (3, 'dev.notify', 'removed-its-feed', '{"eventId":12,"channelId":"r1"}', CURRENT_TIMESTAMP, 'pending'),
      (4, 'dev.notify', 'alpha', '{"eventId":11,"channelId":"a1"}', CURRENT_TIMESTAMP, 'done'),
      (5, 'sd.meeting.remind', 'alpha', '{"meetingId":12}', CURRENT_TIMESTAMP, 'pending');
  `);
}

/** What each server has afterwards, oldest first. */
const events = (db: DatabaseSync) =>
  db
    .prepare('SELECT * FROM FeedEvent ORDER BY id')
    .all()
    .map((row) => `${row.guildId}: ${row.deliveryId} ${row.title}`);
const EVENTS = [
  'alpha: github:one#0 3 commits',
  'beta: github:one#0 3 commits',
  'alpha: github:two#0 CI #1 failed',
  'beta: github:two#0 CI #1 failed',
  'alpha: jira:abc#0 APP-1 Login',
  'gamma: jira:abc#0 APP-1 Login',
  'alpha: jira:abc#1 APP-1 Login',
  'gamma: jira:abc#1 APP-1 Login',
];

/** Which event each saved job would post, and in which server and channel. */
const jobs = (db: DatabaseSync) =>
  db
    .prepare('SELECT * FROM Job ORDER BY id')
    .all()
    .map((row) => {
      const payload = JSON.parse(String(row.payload)) as { feedEventId?: number; channelId?: string };
      if (payload.feedEventId === undefined) return `${row.id} ${row.payload}`;
      const event = db.prepare('SELECT * FROM FeedEvent WHERE id = ?').get(payload.feedEventId);
      return `${row.id} ${row.guildId} ${payload.channelId}: ${event?.guildId}'s ${event?.title}`;
    });
const JOBS = [
  "1 alpha a1: alpha's CI #1 failed",
  "2 beta b1: beta's CI #1 failed",
  '4 {"eventId":11,"channelId":"a1"}',
  '5 {"meetingId":12}',
];

/** Everything the migration has no business changing. */
function rest(db: DatabaseSync) {
  const tables = db
    .prepare(
      "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT IN ('FeedConnection', 'FeedEvent', 'Job', 'sqlite_sequence', '_prisma_migrations') ORDER BY name",
    )
    .all();
  return tables.map(({ name, sql }) => [name, sql, db.prepare(`SELECT * FROM "${name}"`).all()]);
}

it('copies each event to the servers that follow it and changes nothing else', { timeout: 30_000 }, () => {
  expect(container.migrate().status).toBe(0);
  const before = container.withDb((db) => {
    seed(db);
    return rest(db);
  });

  container.update();
  expect(container.migrate().status).toBe(0);
  container.withDb((db) => {
    expect(events(db)).toEqual(EVENTS);
    expect(jobs(db)).toEqual(JOBS);
    expect(rest(db)).toEqual(before);
    expect(db.prepare('SELECT * FROM FeedConnection').all()).toEqual([]);
    expect(db.prepare("SELECT * FROM FeedEvent WHERE guildId = 'beta' AND deliveryId = 'github:one#0'").get()).toMatchObject({
      source: 'github', kind: 'push', key: 'o/r', actor: 'gui', actorName: 'gui', url: 'https://x/1', detail: 'By gui',
      count: 3, stream: null, bodyHash: null, createdAt: '2026-12-01 10:00:00',
    });
  });
});

it('ends up the same wherever an earlier try stopped', { timeout: 30_000 }, () => {
  expect(container.migrate().status).toBe(0);
  const { sql, statements } = container;
  expect(statements.length).toBeGreaterThan(8);

  for (let done = 0; done <= statements.length; done++) {
    container.withDb((db) => {
      db.exec('DROP TABLE IF EXISTS FeedConnection; DROP TABLE IF EXISTS FeedEvent; DELETE FROM DevFeed; DELETE FROM DevEvent; DELETE FROM Job;');
      seed(db);
      for (const statement of statements.slice(0, done)) db.exec(statement);
      db.exec(sql);
      expect(events(db), `stopped after ${done}`).toEqual(EVENTS);
      expect(jobs(db), `stopped after ${done}`).toEqual(JOBS);
    });
  }
});

it('starts the bot after the migration was cut off, and on every start after that', { timeout: 60_000 }, () => {
  expect(container.migrate().status).toBe(0);
  container.withDb(seed);
  container.update();
  // Right after the events were copied.
  container.cutOff(container.statements.findIndex((s) => s.includes('INSERT OR IGNORE')) + 1);
  expect(container.migrate().output).toContain('P3009');

  for (let i = 0; i < 2; i++) {
    const { status, output } = container.start();
    expect(status, output).toBe(0);
    expect(output).toContain('bot started');
    container.withDb((db) => {
      expect(events(db)).toEqual(EVENTS);
      expect(jobs(db)).toEqual(JOBS);
    });
  }
});
