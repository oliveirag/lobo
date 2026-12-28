import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Container } from './container.js';

let container: Container;
beforeEach(() => {
  container = new Container('20261226140000_server_removal');
});
afterEach(() => container.remove());

const tables = (db: DatabaseSync) =>
  db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB '_prisma*' ORDER BY name").all();

it('drops the old events and the sites in automod cases, and nothing else, wherever it was cut off', { timeout: 60_000 }, () => {
  expect(container.migrate().status).toBe(0);
  const kept = container.withDb((db) => {
    db.exec(`
      INSERT INTO DevEvent (deliveryId, source, kind, key, title) VALUES ('d', 'jira', 'created', 'APP', 'Old');
      INSERT INTO FeedEvent (guildId, deliveryId, source, kind, key, title) VALUES ('alpha', 'd', 'jira', 'created', 'APP', 'Kept');
      INSERT INTO Server (guildId, joinedAt) VALUES ('alpha', CURRENT_TIMESTAMP);
      INSERT INTO ModCase (guildId, number, action, userId, moderatorId, reason) VALUES
        ('alpha', 1, 'warn', '1', '2', 'Automod: Posted a link (sub.example.com)'),
        ('alpha', 2, 'warn', '1', '2', 'Automod: Posted an invite'),
        ('alpha', 3, 'warn', '1', '2', 'Posted a link (example.com) after I said no'),
        ('alpha', 4, 'warn', '1', '2', NULL);
    `);
    return tables(db).filter((t) => t.name !== 'DevEvent');
  });
  container.update();
  // Made the new table, but didn't get to the old one.
  container.cutOff(1);
  expect(container.migrate().output).toContain('P3009');

  for (let i = 0; i < 2; i++) {
    const { status, output } = container.start();
    expect(status, output).toBe(0);
    expect(output).toContain('bot started');
    container.withDb((db) => {
      expect(tables(db).filter((t) => t.name !== 'ServerRemoval')).toEqual(kept);
      expect(db.prepare('SELECT title FROM FeedEvent').all()).toEqual([{ title: 'Kept' }]);
      expect(db.prepare('SELECT reason FROM ModCase ORDER BY number').all().map((c) => c.reason)).toEqual([
        'Automod: Posted a link',
        'Automod: Posted an invite',
        'Posted a link (example.com) after I said no',
        null,
      ]);
      // Saved since the first start, so the second one must keep it.
      db.exec("INSERT OR IGNORE INTO ServerRemoval (guildId, removedAt) VALUES ('beta', CURRENT_TIMESTAMP)");
      expect(db.prepare('SELECT guildId FROM ServerRemoval').all()).toEqual([{ guildId: 'beta' }]);
    });
  }
});

it('starts after being cut off at the very end', { timeout: 60_000 }, () => {
  expect(container.migrate().status).toBe(0);
  container.update();
  container.cutOff(container.statements.length);
  const { status, output } = container.start();
  expect(status, output).toBe(0);
  expect(output).toContain('bot started');
});
