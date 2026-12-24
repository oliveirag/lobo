import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * A copy of what the container has, in its own folder with its own database file. Only the bot itself is a stub.
 * Starts with every migration older than `migration`.
 */
export class Container {
  private readonly dir = mkdtempSync(join(tmpdir(), 'lobo-migration-'));
  private readonly file = join(this.dir, 'sample.db');

  constructor(private readonly migration: string) {
    mkdirSync(join(this.dir, 'prisma/migrations'), { recursive: true });
    mkdirSync(join(this.dir, 'dist'));
    copyFileSync('package.json', join(this.dir, 'package.json'));
    copyFileSync('prisma/schema.prisma', join(this.dir, 'prisma/schema.prisma'));
    symlinkSync(resolve('node_modules'), join(this.dir, 'node_modules'));
    writeFileSync(join(this.dir, 'dist/deploy.js'), '');
    writeFileSync(join(this.dir, 'dist/index.js'), "console.log('bot started');");
    this.addMigrations((name) => name < migration || name === 'migration_lock.toml');
  }

  get sql(): string {
    return readFileSync(join('prisma/migrations', this.migration, 'migration.sql'), 'utf8');
  }
  get statements(): string[] {
    return this.sql.split(/;\s*$/m).filter((s) => s.trim());
  }

  private addMigrations(wanted: (name: string) => boolean): void {
    for (const name of readdirSync('prisma/migrations').filter(wanted)) {
      cpSync(join('prisma/migrations', name), join(this.dir, 'prisma/migrations', name), { recursive: true });
    }
  }
  /** Adds the migration under test. */
  update(): void {
    this.addMigrations((name) => name === this.migration);
  }
  addBrokenMigration(): void {
    const dir = join(this.dir, 'prisma/migrations/20990101000000_broken');
    mkdirSync(dir);
    writeFileSync(join(dir, 'migration.sql'), 'SELECT * FROM nope;');
  }

  run(command: string, ...args: string[]) {
    const { status, stdout, stderr } = spawnSync(command, args, {
      cwd: this.dir,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: `file:${this.file}` },
    });
    return { status, output: stdout + stderr };
  }
  migrate() {
    return this.run('node_modules/.bin/prisma', 'migrate', 'deploy');
  }
  /** Starts the way the Dockerfile does. */
  start() {
    const cmd = /^CMD (\[.*\])$/m.exec(readFileSync('Dockerfile', 'utf8'))![1]!;
    const [shell, ...args] = JSON.parse(cmd) as [string, ...string[]];
    return this.run(shell, ...args);
  }

  withDb<T>(use: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.file);
    try {
      return use(db);
    } finally {
      db.close();
    }
  }

  /** Runs the migration's first statements, then leaves what Prisma leaves behind when it is killed there. */
  cutOff(statements: number): void {
    this.withDb((db) => {
      for (const statement of this.statements.slice(0, statements)) db.exec(statement);
      db.prepare('INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at) VALUES (?, ?, ?, ?)').run(
        'cut-off',
        'x',
        this.migration,
        Date.now(),
      );
    });
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
