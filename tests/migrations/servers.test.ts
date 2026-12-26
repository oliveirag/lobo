import { afterEach, beforeEach, expect, it } from 'vitest';
import { Container } from './container.js';

let container: Container;
beforeEach(() => {
  container = new Container('20261226040000_servers');
});
afterEach(() => container.remove());

it('starts the bot after the migration was cut off, keeping servers saved since', { timeout: 60_000 }, () => {
  expect(container.migrate().status).toBe(0);
  container.update();
  // Right after the table was created.
  container.cutOff(container.statements.length);
  expect(container.migrate().output).toContain('P3009');

  for (let i = 0; i < 2; i++) {
    const { status, output } = container.start();
    expect(status, output).toBe(0);
    expect(output).toContain('bot started');
    container.withDb((db) => {
      db.exec(`INSERT OR IGNORE INTO Server (guildId, joinedAt) VALUES ('alpha', CURRENT_TIMESTAMP)`);
      expect(db.prepare('SELECT guildId FROM Server').all()).toHaveLength(1);
    });
  }
});
