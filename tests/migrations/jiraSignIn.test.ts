import { afterEach, beforeEach, expect, it } from 'vitest';
import { Container } from './container.js';

let container: Container;
beforeEach(() => {
  container = new Container('20261225070000_jira_sign_in');
});
afterEach(() => container.remove());

it('starts the bot after the migration was cut off, keeping connections made since', { timeout: 60_000 }, () => {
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
      db.exec(`INSERT OR IGNORE INTO JiraConnection (guildId, cloudId, siteName, siteUrl, login, updatedAt) VALUES ('alpha', 'c', 'Acme', 'https://acme.example', 'x', CURRENT_TIMESTAMP)`);
      expect(db.prepare('SELECT guildId FROM JiraConnection').all()).toHaveLength(1);
    });
  }
});
