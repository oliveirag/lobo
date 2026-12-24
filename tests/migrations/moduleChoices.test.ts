import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';

const migration = '20261223231500_module_choices';
const sql = () => readFileSync(join('prisma/migrations', migration, 'migration.sql'), 'utf8');

// A copy of what the container has, in its own folder with its own database file. Only the bot itself is a stub.
let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lobo-migration-'));
  file = join(dir, 'sample.db');
  mkdirSync(join(dir, 'prisma/migrations'), { recursive: true });
  mkdirSync(join(dir, 'dist'));
  copyFileSync('package.json', join(dir, 'package.json'));
  copyFileSync('prisma/schema.prisma', join(dir, 'prisma/schema.prisma'));
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
  writeFileSync(join(dir, 'dist/deploy.js'), '');
  writeFileSync(join(dir, 'dist/index.js'), "console.log('bot started');");
  addMigrations((name) => name < migration || name === 'migration_lock.toml');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function addMigrations(wanted: (name: string) => boolean) {
  for (const name of readdirSync('prisma/migrations').filter(wanted)) {
    cpSync(join('prisma/migrations', name), join(dir, 'prisma/migrations', name), { recursive: true });
  }
}

function run(command: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync(command, args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: `file:${file}` },
  });
  return { status, output: stdout + stderr };
}
const migrate = () => run('node_modules/.bin/prisma', 'migrate', 'deploy');

/** Starts the container the way the Dockerfile does. */
function start() {
  const cmd = /^CMD (\[.*\])$/m.exec(readFileSync('Dockerfile', 'utf8'))![1]!;
  const [shell, ...args] = JSON.parse(cmd) as [string, ...string[]];
  return run(shell, ...args);
}

function withDb<T>(use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/** Servers named after what they had before the migration. */
function seed(db: DatabaseSync) {
  db.exec(`
    INSERT INTO GuildConfig (guildId, disabledModules, updatedAt) VALUES
      ('turned-off', 'dev,fun,pp,sd', CURRENT_TIMESTAMP),
      ('team-off-only', 'sd', CURRENT_TIMESTAMP),
      ('only-pp', 'pp', CURRENT_TIMESTAMP),
      ('everything-on', '', CURRENT_TIMESTAMP),
      ('no-data', 'ai,automod,logs,mod,roles,suggestions,utils,welcome', CURRENT_TIMESTAMP);

    INSERT INTO DevFeed (guildId, source, key, channelId) VALUES
      ('team-and-feeds', 'github', 'o/r', 'c'), ('team-and-feeds', 'jira', 'APP', 'c'),
      ('feeds-only', 'jira', 'APP', 'c'), ('turned-off', 'jira', 'APP', 'c'), ('team-off-only', 'jira', 'APP', 'c');
    INSERT INTO DevSettings (guildId, updatedAt) VALUES ('feed-settings', CURRENT_TIMESTAMP);

    INSERT INTO SdMember (guildId, userId, githubLogin, updatedAt) VALUES
      ('team-and-feeds', 'u', 'gui', CURRENT_TIMESTAMP), ('team-and-feeds', 'v', 'ana', CURRENT_TIMESTAMP),
      ('turned-off', 'u', 'gui', CURRENT_TIMESTAMP), ('team-off-only', 'u', 'gui', CURRENT_TIMESTAMP),
      ('everything-on', 'u', 'gui', CURRENT_TIMESTAMP);
    INSERT INTO SdSettings (guildId, timezone, standupChannelId, updatedAt) VALUES
      ('team-and-feeds', 'Europe/London', 'c', CURRENT_TIMESTAMP), ('team-settings', 'UTC', NULL, CURRENT_TIMESTAMP);
    INSERT INTO SdDeadline (guildId, title, dueAt, createdBy) VALUES
      ('team-and-feeds', 'Demo', CURRENT_TIMESTAMP, 'u'), ('deadline', 'Demo', CURRENT_TIMESTAMP, 'u');
    INSERT INTO SdStandup (id, guildId, channelId, messageId, day, closesAt) VALUES
      (1, 'team-and-feeds', 'c', 'm1', '2026-12-23', CURRENT_TIMESTAMP),
      (2, 'standup', 'c', 'm2', '2026-12-23', CURRENT_TIMESTAMP);
    INSERT INTO SdStandupEntry (standupId, userId, yesterday, today, updatedAt) VALUES (1, 'u', 'Plan', 'Build', CURRENT_TIMESTAMP);
    INSERT INTO SdMeeting (id, guildId, channelId, messageId, title, startsAt, durationMin, createdBy) VALUES
      (1, 'team-and-feeds', 'c', 'm3', 'Sync', CURRENT_TIMESTAMP, 30, 'u'),
      (2, 'meeting', 'c', 'm4', 'Sync', CURRENT_TIMESTAMP, 30, 'u');
    INSERT INTO SdRsvp (meetingId, userId, status, updatedAt) VALUES (1, 'u', 'yes', CURRENT_TIMESTAMP);
    INSERT INTO Job (type, guildId, payload, runAt) VALUES
      ('sd.meeting.remind', 'team-and-feeds', '{"meetingId":1}', CURRENT_TIMESTAMP);
  `);
}

const EXPECTED = [
  'deadline team on',
  'everything-on team on',
  'feed-settings dev on',
  'feeds-only dev on',
  'meeting team on',
  'no-data ai off',
  'no-data automod off',
  'no-data logs off',
  'no-data mod off',
  'no-data roles off',
  'no-data suggestions off',
  'no-data utils off',
  'no-data welcome off',
  'standup team on',
  'team-and-feeds dev on',
  'team-and-feeds team on',
  'team-off-only dev on',
  'team-off-only team off',
  'team-settings team on',
  'turned-off dev off',
  'turned-off fun off',
  'turned-off team off',
];

const choices = (db: DatabaseSync) =>
  db
    .prepare('SELECT * FROM ModuleChoice ORDER BY guildId, module')
    .all()
    .map((row) => `${row.guildId} ${row.module} ${row.enabled ? 'on' : 'off'}`);

/** Every table except the new one and Prisma's own: its definition and its rows. */
function rest(db: DatabaseSync) {
  const tables = db
    .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT IN ('ModuleChoice', '_prisma_migrations') ORDER BY name")
    .all();
  return tables.map(({ name, sql: definition }) => [name, definition, db.prepare(`SELECT * FROM "${name}"`).all()]);
}

it('keeps each server’s choices, turns on what it uses, and changes nothing else', { timeout: 30_000 }, () => {
  expect(migrate().status).toBe(0);
  const before = withDb((db) => {
    seed(db);
    return rest(db);
  });

  addMigrations((name) => name === migration);
  expect(migrate().status).toBe(0);
  withDb((db) => {
    expect(choices(db)).toEqual(EXPECTED);
    expect(rest(db)).toEqual(before);
  });
});

it('ends up the same wherever an earlier try stopped', { timeout: 30_000 }, () => {
  expect(migrate().status).toBe(0);
  withDb(seed);
  const statements = sql().split(/;\s*$/m).filter((s) => s.trim());
  expect(statements.length).toBeGreaterThan(5);

  for (let done = 0; done <= statements.length; done++) {
    withDb((db) => {
      db.exec('DROP TABLE IF EXISTS ModuleChoice');
      for (const statement of statements.slice(0, done)) db.exec(statement);
      db.exec(sql());
      expect(choices(db), `stopped after ${done}`).toEqual(EXPECTED);
    });
  }
});

it('starts the bot after a migration was cut off, and on every start after that', { timeout: 60_000 }, () => {
  expect(migrate().status).toBe(0);
  addMigrations((name) => name === migration);
  // What Prisma leaves behind when it is killed partway through.
  withDb((db) => {
    seed(db);
    for (const statement of sql().split(/;\s*$/m).slice(0, 3)) db.exec(statement);
    db.prepare('INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at) VALUES (?, ?, ?, ?)').run(
      'cut-off',
      'x',
      migration,
      Date.now(),
    );
  });
  expect(migrate().output).toContain('P3009');

  for (let i = 0; i < 2; i++) {
    const { status, output } = start();
    expect(status, output).toBe(0);
    expect(output).toContain('bot started');
    withDb((db) => expect(choices(db)).toEqual(EXPECTED));
  }
});

it('starts the bot on a new database', { timeout: 60_000 }, () => {
  addMigrations((name) => name === migration);
  const { status, output } = start();
  expect(status, output).toBe(0);
  expect(output).toContain('bot started');
  expect(output).not.toMatch(/error/i);
  withDb((db) => expect(choices(db)).toEqual([]));
});

it('does not start the bot when a migration fails', { timeout: 60_000 }, () => {
  mkdirSync(join(dir, 'prisma/migrations/20990101000000_broken'));
  writeFileSync(join(dir, 'prisma/migrations/20990101000000_broken/migration.sql'), 'SELECT * FROM nope;');
  const { status, output } = start();
  expect(status).not.toBe(0);
  expect(output).not.toContain('bot started');
});
