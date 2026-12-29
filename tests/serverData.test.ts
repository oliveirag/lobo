import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVER_TABLES } from '../src/core/serverData.js';
import { prisma } from '../src/db.js';
import { startBot, type TestBot } from './bot.js';
import { apiError, type FakeServer } from './discord.js';

const DAY = 86_400_000;
type Row = Record<string, unknown>;
interface Column {
  name: string;
  type: string;
}
interface Table {
  name: string;
  columns: Column[];
  /** Tables whose rows take this table's rows with them when they're deleted, and the column that points there. */
  parents: { table: string; from: string; to: string }[];
}

/** Every table in the database, read from the database itself. */
async function readTables(): Promise<Table[]> {
  const names = await prisma.$queryRawUnsafe<{ name: string }[]>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_prisma_migrations' ORDER BY name",
  );
  return Promise.all(
    names.map(async ({ name }) => {
      const columns = await prisma.$queryRawUnsafe<Column[]>(`SELECT name, type FROM pragma_table_info('${name}')`);
      const keys = await prisma.$queryRawUnsafe<{ table: string; from: string; to: string; on_delete: string }[]>(
        `SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list('${name}')`,
      );
      return { name, columns, parents: keys.filter((k) => k.on_delete === 'CASCADE') };
    }),
  );
}

/** Tables that would keep a server's rows after the deletion. */
function leftOut(tables: Table[]): string[] {
  const listed = new Set<string>(SERVER_TABLES);
  const deleted = (name: string): boolean => {
    const table = tables.find((t) => t.name === name);
    if (!table) return false;
    if (table.columns.some((c) => c.name === 'guildId')) return listed.has(name);
    return table.parents.some((p) => deleted(p.table));
  };
  return tables.filter((t) => !deleted(t.name)).map((t) => t.name);
}

describe('the list of tables a server owns', () => {
  it('has every table in the database', async () => {
    const tables = await readTables();
    expect(tables.length).toBeGreaterThan(30);
    expect(leftOut(tables)).toEqual([]);
    expect(SERVER_TABLES.filter((name) => !tables.some((t) => t.name === name))).toEqual([]);
  });

  it('would notice a new table', async () => {
    const own = [
      'CREATE TABLE "NewThing" ("id" INTEGER PRIMARY KEY, "guildId" TEXT NOT NULL)',
      'CREATE TABLE "NewPart" ("id" INTEGER PRIMARY KEY, "thingId" INTEGER REFERENCES "NewThing" ("id") ON DELETE CASCADE)',
      'CREATE TABLE "NewVote" ("id" INTEGER PRIMARY KEY, "suggestionId" INTEGER REFERENCES "Suggestion" ("id"))',
      'CREATE TABLE "NewOther" ("id" INTEGER PRIMARY KEY, "serverId" TEXT NOT NULL)',
    ];
    try {
      for (const sql of own) await prisma.$executeRawUnsafe(sql);
      expect(leftOut(await readTables())).toEqual(['NewOther', 'NewPart', 'NewThing', 'NewVote']);
    } finally {
      for (const name of ['NewOther', 'NewVote', 'NewPart', 'NewThing']) await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${name}"`);
    }
  });
});

let bot: TestBot;
let a: FakeServer;
let b: FakeServer;
const manager = (server: FakeServer) => server.member('mia', { permissions: PermissionFlagsBits.ManageGuild });
const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** Everything in the database that belongs to a server, table by table. */
async function rowsOf(server: FakeServer): Promise<Record<string, Row[]>> {
  const tables = await readTables();
  const found: Record<string, Row[]> = {};
  const read = async (table: Table): Promise<Row[]> => {
    if (found[table.name]) return found[table.name]!;
    const all = await prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM "${table.name}"`);
    const parent = table.parents[0];
    if (!parent) return (found[table.name] = all.filter((r) => r.guildId === server.id));
    const ids = new Set((await read(tables.find((t) => t.name === parent.table)!)).map((r) => r[parent.to]));
    return (found[table.name] = all.filter((r) => ids.has(r[parent.from])));
  };
  for (const table of tables) await read(table);
  return Object.fromEntries(Object.entries(found).filter(([, rows]) => rows.length > 0));
}

let made = 0;
/** Puts a row in every table that has none for this server yet, whatever its columns are. */
async function fillEveryTable(server: FakeServer): Promise<void> {
  const tables = await readTables();
  const done = new Set(['ServerRemoval', ...Object.keys(await rowsOf(server))]);
  const fill = async (table: Table): Promise<void> => {
    if (done.has(table.name)) return;
    done.add(table.name);
    const row: Row = {};
    for (const { name, type } of table.columns) {
      made++;
      // New enough that lobo doesn't delete the row for its age.
      if (/DATETIME/i.test(type)) row[name] = Date.now() + made;
      else row[name] = /INT|BOOL/i.test(type) ? made + 1_000_000 : `made ${made}`;
    }
    if ('guildId' in row) row.guildId = server.id;
    for (const parent of table.parents) {
      await fill(tables.find((t) => t.name === parent.table)!);
      row[parent.from] = (await rowsOf(server))[parent.table]![0]![parent.to];
    }
    const names = Object.keys(row);
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${table.name}" (${names.map((n) => `"${n}"`).join()}) VALUES (${names.map(() => '?').join()})`,
      ...names.map((n) => row[n]),
    );
  };
  for (const table of tables) await fill(table);
}

describe('30 days after a removal', () => {
  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    b = bot.server('Beta');
    await bot.connected();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await bot.stop();
  });

  it('deletes everything of that server, in every table, and nothing of another', async () => {
    for (const server of [a, b]) await fillEveryTable(server);
    const before = await rowsOf(b);
    expect(Object.keys(before)).toHaveLength((await readTables()).length - 1);
    await bot.removedFrom(a);
    wait(30 * DAY - 60_000);
    await bot.hourlyCheck();
    expect(Object.keys(await rowsOf(a))).toHaveLength((await readTables()).length - 2);

    wait(2 * 60_000);
    await bot.hourlyCheck();
    expect(await rowsOf(a)).toEqual({});
    expect(await rowsOf(b)).toEqual(before);
  });

  it('counts from the removal, across restarts', async () => {
    await fillEveryTable(a);
    bot = await bot.restart(() => bot.leaves(a));
    wait(20 * DAY);
    bot = await bot.restart();
    expect(await rowsOf(a)).toHaveProperty('Server');
    wait(11 * DAY);
    bot = await bot.restart();
    expect(await rowsOf(a)).toEqual({});
  });

  it('never happens to a server that added him back, not even at the last moment', async () => {
    await bot.command(manager(a), 'config modules disable', { module: 'fun' });
    await bot.removedFrom(a);
    wait(31 * DAY);
    // Added back right after Discord said he's out.
    const ask = bot.client.guilds.fetch;
    bot.client.guilds.fetch = (async (wanted: { guild: string; force: true; cache: false }) => {
      try {
        return await ask(wanted);
      } finally {
        if (wanted.guild === a.id) bot.joins(a);
      }
    }) as typeof ask;
    await bot.hourlyCheck();
    expect(bot.client.guilds.cache.has(a.id)).toBe(true);
    bot.client.guilds.fetch = ask;
    await bot.addedTo(a);
    expect((await bot.command(a.member('al'), 'coinflip')).text).toContain('off in this server');

    await bot.removedFrom(a);
    wait(29 * DAY);
    bot = await bot.restart(() => bot.joins(a));
    wait(40 * DAY);
    await bot.hourlyCheck();
    expect((await bot.command(a.member('al'), 'coinflip')).text).toContain('off in this server');
    expect(await rowsOf(a)).not.toHaveProperty('ServerRemoval');
  });

  it("starts the 30 days over after he was back", async () => {
    await bot.removedFrom(a);
    wait(20 * DAY);
    await bot.addedTo(a);
    await bot.removedFrom(a);
    wait(20 * DAY);
    await bot.hourlyCheck();
    expect(await rowsOf(a)).toHaveProperty('Server');
  });

  it("waits while Discord can't confirm that he's out", async () => {
    await bot.removedFrom(a);
    wait(31 * DAY);
    bot.client.failLookups = apiError(500);
    await bot.hourlyCheck();
    expect(await rowsOf(a)).toHaveProperty('Server');
    bot.client.failLookups = null;
    // Still in it after all, while discord.js doesn't know.
    bot.client.unlisted.set(a.id, a);
    await bot.hourlyCheck();
    expect(await rowsOf(a)).toHaveProperty('Server');
    bot.client.unlisted.clear();
    await bot.hourlyCheck();
    expect(await rowsOf(a)).toEqual({});
  });

  it('deletes all or nothing, and finishes the next time after it was cut off', async () => {
    await fillEveryTable(a);
    await bot.removedFrom(a);
    const before = await rowsOf(a);
    wait(31 * DAY);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER cut BEFORE DELETE ON "Server" BEGIN SELECT RAISE(ABORT, 'cut off'); END`);
    await bot.hourlyCheck();
    expect(bot.errors.splice(0)).toHaveLength(1);
    expect(await rowsOf(a)).toEqual(before);
    await prisma.$executeRawUnsafe('DROP TRIGGER cut');
    bot = await bot.restart();
    expect(await rowsOf(a)).toEqual({});
  });

  it('leaves nothing in memory either: adding him back is like the first time', async () => {
    await bot.command(manager(a), 'config modules disable', { module: 'fun' });
    await bot.command(manager(a), 'config logs set', { kind: 'members', channel: a.channel('log') });
    await bot.command(manager(a), 'config automod rule', { name: 'invites', enabled: true });
    await bot.memberJoins(a.member('cy'));
    await bot.say(a.member('dee'), 'discord.gg/spam');
    expect(a.channel('log').sent).toHaveLength(1);
    expect(a.channel('general').sent.at(-1)!.text).toContain('discord invite');

    await bot.removedFrom(a);
    // Still on their way when he was removed, so his settings are read once more.
    expect((await bot.command(a.member('gus'), 'coinflip')).text).toContain('off in this server');
    await bot.say(a.member('hal'), 'discord.gg/spam');
    wait(31 * DAY);
    await bot.hourlyCheck();
    await bot.addedTo(a);
    const said = a.channel('general').sent.length;
    expect((await bot.command(a.member('al'), 'coinflip')).text).toMatch(/heads|tails/i);
    await bot.memberJoins(a.member('eve'));
    await bot.say(a.member('fay'), 'discord.gg/spam');
    expect(a.channel('log').sent).toHaveLength(1);
    expect(a.channel('general').sent).toHaveLength(said);
  });
});

describe('data of servers lobo has no record of', () => {
  const old = '123456789012345678';
  const left = async () => [
    await prisma.feedConnection.count({ where: { guildId: old } }),
    await prisma.jiraConnection.count({ where: { guildId: old } }),
    await prisma.modNote.count({ where: { guildId: old } }),
  ];

  /** They removed him before he wrote down where he is. */
  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    await prisma.modNote.create({ data: { guildId: old, userId: '1', authorId: '2', text: 'old' } });
    await prisma.feedConnection.create({ data: { guildId: old, source: 'github', addressHash: 'h', webhook: 'w' } });
    await prisma.jiraConnection.create({ data: { guildId: old, cloudId: 'c', siteName: 's', siteUrl: 'u', login: 'l' } });
    await prisma.modNote.create({ data: { guildId: a.id, userId: '1', authorId: '2', text: 'here' } });
  });
  afterEach(async () => {
    vi.useRealTimers();
    await bot.stop();
  });

  it('loses its logins at the first start, and the rest 30 days later', async () => {
    await bot.connected();
    expect(await left()).toEqual([0, 0, 1]);
    vi.setSystemTime(Date.now() + 29 * DAY);
    bot = await bot.restart();
    expect(await left()).toEqual([0, 0, 1]);
    vi.setSystemTime(Date.now() + 2 * DAY);
    await bot.hourlyCheck();
    expect(await left()).toEqual([0, 0, 0]);
    expect(await prisma.modNote.count({ where: { guildId: a.id } })).toBe(1);
  });

  it("stays while Discord can't say whether he is there, or says he is", async () => {
    bot.client.failLookups = apiError(500);
    await bot.connected();
    expect(await left()).toEqual([1, 1, 1]);
    bot = await bot.restart(() => {
      bot.client.failLookups = null;
      bot.client.unlisted.set(old, a);
    });
    vi.setSystemTime(Date.now() + 40 * DAY);
    await bot.hourlyCheck();
    expect(await left()).toEqual([1, 1, 1]);
  });
});

describe('chat messages', () => {
  it("aren't saved anywhere", async () => {
    bot = await startBot({ gemini: { apiKey: 'fake', model: 'fake' } });
    a = bot.server('Alpha');
    await bot.connected();
    const boss = manager(a);
    await bot.command(boss, 'config logs set', { kind: 'all', channel: a.channel('log') });
    for (const name of ['links', 'invites', 'caps', 'duplicates']) {
      await bot.command(manager(a), 'config automod rule', { name, enabled: true, action: 'warn' });
    }
    const ana = a.member('ana');
    await bot.say(ana, `<@${bot.client.user.id}> what is a sekrit?`);
    await bot.say(ana, 'just a sekrit between us');
    await bot.say(a.member('bo'), 'look at https://sekrit.example/sekrit');
    await bot.say(a.member('cy'), 'SEKRIT SEKRIT SEKRIT');
    await bot.say(a.member('dee'), 'discord.gg/sekrit');
    expect(await prisma.modCase.count()).toBe(3);

    const saved = await Promise.all((await readTables()).map((t) => prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM "${t.name}"`)));
    const text = JSON.stringify(saved, (_, value: unknown) => (typeof value === 'bigint' ? String(value) : value));
    expect(text).toContain('Automod');
    expect(text.toLowerCase()).not.toContain('sekrit');
    await bot.stop();
  });
});
