import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';

const migration = '20261223220000_drop_prizepicks';

function seed(db: DatabaseSync) {
  db.exec(`
    INSERT INTO GuildConfig (guildId, disabledModules, updatedAt) VALUES ('g', 'fun,pp', CURRENT_TIMESTAMP);
    INSERT INTO Job (type, payload, runAt) VALUES ('reminder', '{}', CURRENT_TIMESTAMP);
    INSERT INTO DevFeed (guildId, source, key, channelId) VALUES ('g', 'jira', 'SD', 'c');
    INSERT INTO DevEvent (deliveryId, source, kind, key, title) VALUES ('d', 'jira', 'created', 'SD', 'Task');
    INSERT INTO DevSettings (guildId, updatedAt) VALUES ('g', CURRENT_TIMESTAMP);
    INSERT INTO SdMember (guildId, userId, updatedAt) VALUES ('g', 'u', CURRENT_TIMESTAMP);
    INSERT INTO SdSettings (guildId, updatedAt) VALUES ('g', CURRENT_TIMESTAMP);
    INSERT INTO SdDeadline (guildId, title, dueAt, createdBy) VALUES ('g', 'Demo', CURRENT_TIMESTAMP, 'u');
    INSERT INTO SdStandup (id, guildId, channelId, day, closesAt) VALUES (1, 'g', 'c', '2026-12-23', CURRENT_TIMESTAMP);
    INSERT INTO SdStandupEntry (standupId, userId, yesterday, today, updatedAt) VALUES (1, 'u', 'Plan', 'Build', CURRENT_TIMESTAMP);
    INSERT INTO SdMeeting (id, guildId, channelId, title, startsAt, durationMin, createdBy)
      VALUES (1, 'g', 'c', 'Sync', CURRENT_TIMESTAMP, 30, 'u');
    INSERT INTO SdRsvp (meetingId, userId, status, updatedAt) VALUES (1, 'u', 'yes', CURRENT_TIMESTAMP);
    INSERT INTO AiSettings (guildId, updatedAt) VALUES ('g', CURRENT_TIMESTAMP);
    INSERT INTO ModCase (guildId, number, action, userId, moderatorId) VALUES ('g', 1, 'warn', 'u', 'm');
    INSERT INTO ModNote (guildId, userId, authorId, text) VALUES ('g', 'u', 'm', 'Note');
    INSERT INTO ModSettings (guildId, updatedAt) VALUES ('g', CURRENT_TIMESTAMP);
    INSERT INTO LogRoute (guildId, kind, channelId) VALUES ('g', 'members', 'c');
    INSERT INTO LogIgnore (guildId, channelId) VALUES ('g', 'other');
    INSERT INTO AutomodRule (guildId, rule) VALUES ('g', 'spam');
    INSERT INTO AutomodSettings (guildId, updatedAt) VALUES ('g', CURRENT_TIMESTAMP);
    INSERT INTO RolePanel (id, guildId, channelId, title) VALUES (1, 'g', 'c', 'Colors');
    INSERT INTO RolePanelOption (panelId, roleId, label) VALUES (1, 'r', 'Blue');
    INSERT INTO ReactionRole (guildId, channelId, messageId, emoji, roleId) VALUES ('g', 'c', 'msg', '👍', 'r');
    INSERT INTO AutoRole (guildId, roleId, target) VALUES ('g', 'r', 'humans');
    INSERT INTO WelcomeSettings (guildId, updatedAt) VALUES ('g', CURRENT_TIMESTAMP);
    INSERT INTO SuggestionSettings (guildId, updatedAt) VALUES ('g', CURRENT_TIMESTAMP);
    INSERT INTO Suggestion (id, guildId, number, authorId, content, channelId) VALUES (1, 'g', 1, 'u', 'Idea', 'c');
    INSERT INTO SuggestionVote (suggestionId, userId, value) VALUES (1, 'u', 1);
    INSERT INTO Reminder (guildId, channelId, userId, text, dueAt) VALUES ('g', 'c', 'u', 'Call', CURRENT_TIMESTAMP);
    INSERT INTO Giveaway (id, guildId, number, channelId, hostId, prize, winnerCount, endsAt)
      VALUES (1, 'g', 1, 'c', 'u', 'Nitro', 1, CURRENT_TIMESTAMP);
    INSERT INTO GiveawayEntry (giveawayId, userId) VALUES (1, 'u');
    INSERT INTO PpTrack (guildId, profileId, channelId, addedById) VALUES ('g', 'p', 'c', 'u');
    INSERT INTO PpSeen (guildId, profileId, wagerId) VALUES ('g', 'p', 'w');
  `);
}

function snapshot(db: DatabaseSync) {
  const tables = db.prepare(`
    SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name != '_prisma_migrations'
  `).all();
  const schema = db.prepare('SELECT name, sql FROM sqlite_schema WHERE tbl_name = ? ORDER BY name');
  return Object.fromEntries(tables.map(({ name }) => {
    const rows = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all();
    expect(rows.length, `Missing sample data in ${name}`).toBeGreaterThan(0);
    return [String(name), { schema: schema.all(name), rows }];
  }));
}

it('drops only the two PrizePicks tables and preserves all other schemas and rows', { timeout: 15_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'lobo-migration-'));
  const file = join(dir, 'sample.db');
  const migrations = join(dir, 'migrations');
  const deploy = () => execFileSync(resolve('node_modules/.bin/prisma'), ['migrate', 'deploy'], {
    cwd: dir,
    env: { ...process.env, DATABASE_URL: `file:${file}` },
  });

  try {
    copyFileSync('prisma/schema.prisma', join(dir, 'schema.prisma'));
    mkdirSync(migrations);
    for (const name of readdirSync('prisma/migrations')) {
      if (name < migration || name === 'migration_lock.toml') {
        cpSync(join('prisma/migrations', name), join(migrations, name), { recursive: true });
      }
    }
    deploy();

    const db = new DatabaseSync(file);
    try {
      seed(db);
      const { PpTrack, PpSeen, ...kept } = snapshot(db);
      expect(PpTrack).toBeDefined();
      expect(PpSeen).toBeDefined();

      cpSync(join('prisma/migrations', migration), join(migrations, migration), { recursive: true });
      deploy();
      expect(snapshot(db)).toEqual(kept);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
