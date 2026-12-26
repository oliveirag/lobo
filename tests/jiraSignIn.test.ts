import { inspect } from 'node:util';
import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db.js';
import type { FakeJiraSite } from './atlassian.js';
import { buttonIn, signInLink, startBot, webhookIn, type TestBot } from './bot.js';
import type { FakeMember, FakeServer } from './discord.js';

const manager = (server: FakeServer) => server.member('mia', { permissions: PermissionFlagsBits.ManageGuild });

/** What a site's own webhook sends for a new issue. */
const created = (site: FakeJiraSite, key: string) => ({
  webhookEvent: 'jira:issue_created',
  issue: { key, self: `${site.url}/rest/api/2/issue/1`, fields: { summary: 'New', project: { key: key.split('-')[0] } } },
});

const MINUTE = 60_000;
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

let bot: TestBot;
let a: FakeServer;
let b: FakeServer;

async function twoServers(...options: Parameters<typeof startBot>) {
  bot = await startBot(...options);
  a = bot.server('Alpha');
  b = bot.server('Beta');
  for (const server of [a, b]) {
    await bot.turnOn(server, 'dev');
    await bot.turnOn(server, 'team');
  }
}
afterEach(async () => {
  vi.useRealTimers();
  await bot.stop();
});

/** A server that follows APP and is connected to its own Jira, with one issue in the sprint. */
async function connected(server: FakeServer, name: string) {
  const site = bot.atlassian.site(name);
  site.sprint(`${name} sprint`, [{ key: 'APP-1', summary: `${name} work` }]);
  const account = { sites: [site] };
  await bot.followProject(manager(server), 'APP', server.channel('dev'));
  await bot.connectJira(manager(server), account);
  return { site, account };
}
/** Someone new each time, because /sprint makes people wait. */
const sprint = (server: FakeServer) => bot.command(server.member('someone'), 'sprint');
const boardsAsked = () => bot.atlassian.requests.flatMap((r) => /\/board\/(\d+)\/sprint$/.exec(r)?.[1] ?? []);
const renewalsIn = (requests: string[]) => requests.filter((r) => r === 'POST auth.atlassian.com/oauth/token').length;

describe('connecting Jira', () => {
  beforeEach(() => twoServers());

  it("shows each server the sprint from the Jira it's connected to", async () => {
    const [acme, birch] = [bot.atlassian.site('Acme'), bot.atlassian.site('Birch')];
    acme.sprint('Acme sprint', [{ key: 'APP-1', summary: 'Acme work' }]);
    birch.sprint('Birch sprint', [{ key: 'APP-1', summary: 'Birch work' }]);
    for (const [server, site] of [[a, acme], [b, birch]] as const) {
      await bot.followProject(manager(server), 'APP', server.channel('dev'));
      const reply = await bot.connectJira(manager(server), { sites: [site] });
      expect(reply.ephemeral).toBe(true);
      expect(reply.text).toContain(`Connected to **${site.name}**`);
    }

    const inA = await bot.command(a.member('ana'), 'sprint');
    expect(inA.text).toContain('Acme sprint');
    expect(inA.text).toContain('[APP-1](https://acme.atlassian.net/browse/APP-1) Acme work');
    expect(inA.text).not.toContain('Birch');
    const inB = await bot.command(b.member('ben'), 'sprint');
    expect(inB.text).toContain('Birch work');
    expect(inB.text).not.toContain('Acme');
  });

  describe('/sprint', () => {
    it("refuses projects the server doesn't follow", async () => {
      const acme = bot.atlassian.site('Acme');
      acme.sprint('Payroll sprint', [{ key: 'PAY-1', summary: 'Salaries' }], ['PAY']);
      await bot.followProject(manager(a), 'APP', a.channel('dev'));
      // The other server follows it, which changes nothing here.
      await bot.followProject(manager(b), 'PAY', b.channel('dev'));
      await bot.connectJira(manager(a), { sites: [acme] });
      const before = bot.atlassian.requests.length;
      const reply = await bot.command(a.member('ana'), 'sprint', { project: 'pay' });
      expect(reply.text).toContain("This server doesn't follow PAY");
      expect(reply.text).not.toContain('Salaries');
      expect(bot.atlassian.requests).toHaveLength(before);
    });

    it('shows only the followed project on a board that several projects share', async () => {
      const acme = bot.atlassian.site('Acme');
      const issues = [{ key: 'APP-1', summary: 'Login' }, { key: 'PAY-1', summary: 'Salaries' }];
      acme.sprint('Shared sprint', issues, ['APP', 'PAY']);
      await bot.followProject(manager(a), 'APP', a.channel('dev'));
      await bot.connectJira(manager(a), { sites: [acme] });
      const reply = await bot.command(a.member('ana'), 'sprint');
      expect(reply.text).toContain('Login');
      expect(reply.text).toContain('To do (1)');
      expect(reply.text).not.toContain('Salaries');
      expect(reply.text).toContain('acme.atlassian.net');

      // Even if Jira ignores the filter.
      let filter: string | null = null;
      acme.respond = (url) =>
        url.pathname.endsWith('/issue') && (filter = url.searchParams.get('jql'))
          ? Response.json({ issues: issues.map(({ key, summary }) => ({ key, fields: { summary } })) })
          : undefined;
      expect((await bot.command(a.member('al'), 'sprint')).text).not.toContain('Salaries');
      expect(filter).toBe('project = "APP"');
    });

    it("skips sprints on a shared board that have none of the followed project's issues", async () => {
      const acme = bot.atlassian.site('Acme');
      const pay = { name: 'Payroll sprint', goal: 'Cut salaries', issues: [{ key: 'PAY-1', summary: 'Salaries' }] };
      acme.board(['APP', 'PAY'], [pay, { name: 'App sprint', goal: 'Ship login', issues: [{ key: 'APP-1', summary: 'Login' }] }]);
      await bot.followProject(manager(a), 'APP', a.channel('dev'));
      await bot.connectJira(manager(a), { sites: [acme] });
      const reply = await bot.command(a.member('ana'), 'sprint');
      expect(reply.text).toContain('App sprint');
      expect(reply.text).toContain('Ship login');
      expect(reply.text).not.toMatch(/payroll|salaries/i);

      const birch = bot.atlassian.site('Birch');
      birch.board(['APP', 'PAY'], [pay]);
      await bot.connectJira(manager(a), { sites: [birch] });
      expect((await bot.command(a.member('al'), 'sprint')).text).toBe('APP has no active sprint right now.');

      // The project's own board, listed after the shared one.
      birch.sprint('Own sprint', [{ key: 'APP-2', summary: 'Search' }]);
      expect((await bot.command(a.member('amy'), 'sprint')).text).toContain('Own sprint');
    });

    it("finds a team-managed project's sprint among other boards", async () => {
      const acme = bot.atlassian.site('Acme');
      acme.board(['APP'], null, 'kanban');
      await bot.followProject(manager(a), 'APP', a.channel('dev'));
      await bot.connectJira(manager(a), { sites: [acme] });
      expect((await bot.command(a.member('ana'), 'sprint')).text).toContain("APP's board doesn't use sprints");
      acme.board(['APP'], null, 'simple');
      expect((await bot.command(a.member('al'), 'sprint')).text).toContain("APP's board doesn't use sprints");
      acme.board(['APP'], [{ name: 'Own sprint', issues: [{ key: 'APP-1', summary: 'Login' }] }], 'simple');
      expect((await bot.command(a.member('amy'), 'sprint')).text).toContain('Own sprint');
      acme.board(['APP', 'PAY'], [{ name: 'Payroll sprint', issues: [{ key: 'PAY-1', summary: 'Salaries' }] }]);
      expect((await bot.command(a.member('abe'), 'sprint')).text).toContain('Own sprint');
    });

    it("asks a project's scrum boards first, and kanban boards only when there is nothing else", async () => {
      const acme = bot.atlassian.site('Acme');
      const login = [{ key: 'APP-1', summary: 'Login' }];
      acme.board(['APP'], [{ name: 'Kanban sprint', issues: login }], 'kanban');
      acme.board(['APP'], [{ name: 'Simple sprint', issues: login }], 'simple');
      acme.board(['APP'], [{ name: 'Scrum sprint', issues: login }]);
      await bot.followProject(manager(a), 'APP', a.channel('dev'));
      await bot.connectJira(manager(a), { sites: [acme] });
      expect((await bot.command(a.member('ana'), 'sprint')).text).toContain('Scrum sprint');

      const birch = bot.atlassian.site('Birch');
      birch.board(['APP'], null, 'kanban');
      birch.board(['APP'], []);
      birch.board(['APP'], null, 'simple');
      await bot.connectJira(manager(a), { sites: [birch] });
      bot.atlassian.requests.length = 0;
      expect((await bot.command(a.member('al'), 'sprint')).text).toBe('APP has no active sprint right now.');
      expect(boardsAsked()).toEqual(['2', '3']);
    });

    it('stops looking after a few boards and sprints', async () => {
      const acme = bot.atlassian.site('Acme');
      const others = Array.from({ length: 30 }, (_, i) => ({ name: `Sprint ${i}`, issues: [] }));
      for (let i = 0; i < 30; i++) acme.board(['APP'], others);
      await bot.followProject(manager(a), 'APP', a.channel('dev'));
      await bot.connectJira(manager(a), { sites: [acme] });
      bot.atlassian.requests.length = 0;
      expect((await bot.command(a.member('ana'), 'sprint')).text).toBe('APP has no active sprint right now.');
      expect(bot.atlassian.requests.length).toBeLessThan(20);

      const birch = bot.atlassian.site('Birch');
      for (let i = 0; i < 30; i++) birch.board(['APP'], []);
      await bot.connectJira(manager(a), { sites: [birch] });
      bot.atlassian.requests.length = 0;
      expect((await bot.command(a.member('al'), 'sprint')).text).toBe('APP has no active sprint right now.');
      expect(boardsAsked()).toHaveLength(5);
    });

    it('forgets which site a project was on once the server stops following it', async () => {
      const [acme, birch] = [bot.atlassian.site('Acme'), bot.atlassian.site('Birch')];
      birch.sprint('Birch sprint', [{ key: 'APP-1', summary: 'Birch work' }]);
      const hook = await bot.followProject(manager(a), 'APP', a.channel('dev'));
      await bot.jira(hook, created(acme, 'APP-1'));
      await bot.connectJira(manager(a), { sites: [birch] });
      expect((await bot.command(a.member('ana'), 'sprint')).text).toContain('https://acme.atlassian.net');

      await bot.command(manager(a), 'config dev remove', { source: 'jira', target: 'APP' });
      await prisma.feedEvent.updateMany({ data: { createdAt: new Date(Date.now() - MINUTE) } });
      await bot.command(manager(a), 'config dev add', { source: 'jira', target: 'APP', channel: a.channel('dev') });
      expect((await bot.command(a.member('al'), 'sprint')).text).toContain('Birch work');
    });

    it('refuses a project whose updates come from another Jira site with the same key', async () => {
      const [acme, birch] = [bot.atlassian.site('Acme'), bot.atlassian.site('Birch')];
      acme.sprint('Acme sprint', [{ key: 'APP-1', summary: 'Acme work' }]);
      const hook = await bot.followProject(manager(a), 'APP', a.channel('dev'));
      await bot.connectJira(manager(a), { sites: [acme] });
      await bot.jira(hook, created(birch, 'APP-1'));
      const reply = await bot.command(a.member('ana'), 'sprint');
      expect(reply.text).toContain('https://birch.atlassian.net');
      expect(reply.text).toContain('https://acme.atlassian.net');
      expect(reply.text).not.toContain('Acme work');

      await bot.jira(hook, created(acme, 'APP-2'));
      expect((await bot.command(a.member('al'), 'sprint')).text).toContain('Acme work');
    });

    it('answers a project name of any length', async () => {
      await bot.followProject(manager(a), 'APP', a.channel('dev'));
      expect((await bot.command(a.member('ana'), 'sprint', { project: 'A'.repeat(6_000) })).text).toContain('Use the Jira project key');
    });

    it("explains a project that isn't in the connected Jira", async () => {
      await bot.followProject(manager(a), 'APP', a.channel('dev'));
      await bot.connectJira(manager(a), { sites: [bot.atlassian.site('Acme')] });
      expect((await bot.command(a.member('ana'), 'sprint')).text).toContain("can't find APP");
    });

    it('says how to connect Jira or follow a project first', async () => {
      expect((await bot.command(a.member('ana'), 'sprint')).text).toContain('`/config dev add`');
      await bot.followProject(manager(a), 'APP', a.channel('dev'));
      const reply = await bot.command(a.member('al'), 'sprint');
      expect(reply.text).toContain("Jira isn't connected");
      expect(reply.text).toContain('`/config team jira`');
    });
  });

  describe('linking people by Jira email', () => {
    it("finds them in the server's own Jira", async () => {
      const [acme, birch] = [bot.atlassian.site('Acme'), bot.atlassian.site('Birch')];
      acme.people.push({ email: 'ana@example.com', accountId: 'acc-ana' });
      await bot.connectJira(manager(a), { sites: [acme] });
      await bot.connectJira(manager(b), { sites: [birch] });

      const found = await bot.command(a.member('ana'), 'team link', { jira: 'ana@example.com' });
      expect(found.ephemeral).toBe(true);
      expect(found.text).toContain('Linked');
      expect(found.text).not.toContain('profile link');
      expect((await bot.command(a.member('al'), 'team list')).text).toContain('Jira ✓');

      const missing = await bot.command(b.member('ben'), 'team link', { jira: 'ana@example.com' });
      expect(missing.text).toContain("Jira didn't match that email");
      expect(missing.text).toContain('profile link');
    });

    it('links them anyway without Jira, and explains the profile link', async () => {
      const reply = await bot.command(a.member('ana'), 'team link', { jira: 'ana@example.com' });
      expect(reply.text).toContain('Linked');
      expect(reply.text).toContain('profile link');
      expect(bot.atlassian.requests).toEqual([]);
    });

    it('links them anyway when Jira refuses the login', async () => {
      const account = { sites: [bot.atlassian.site('Acme')] };
      await bot.connectJira(manager(a), account);
      bot.atlassian.revoke(account);
      const reply = await bot.command(a.member('ana'), 'team link', { github: 'ana', jira: 'ana@example.com' });
      expect(reply.text).toContain('Linked');
      expect(reply.text).toContain('needs to reconnect it with `/config team jira`');
      expect(reply.text).toContain('profile link');
    });

    it("keeps someone's working link when Jira can't be asked", async () => {
      const acme = bot.atlassian.site('Acme');
      acme.people.push({ email: 'ana@example.com', accountId: 'acc-ana' });
      await bot.connectJira(manager(a), { sites: [acme] });
      const ana = a.member('ana');
      await bot.command(ana, 'team link', { jira: 'ana@example.com' });

      bot.atlassian.respond = () => new Response(null, { status: 503 });
      const down = await bot.command(ana, 'team link', { github: 'ana-dev', jira: 'ana@example.com' });
      expect(down.text).toContain('kept');
      expect(down.text).toContain('profile link');
      bot.atlassian.respond = null;
      const panel = (await bot.command(manager(a), 'config team jira')).answer;
      await bot.click(manager(a), buttonIn(panel, 'Disconnect'));
      await bot.command(ana, 'team link', { jira: 'ana@example.com' });
      const list = (await bot.command(a.member('al'), 'team list')).text;
      expect(list).toContain('Jira ✓');
      expect(list).toContain('ana-dev');
    });
  });
});

describe('chat', () => {
  beforeEach(async () => {
    await twoServers({ gemini: { apiKey: 'test-gemini-key', model: 'test-model' } });
    for (const server of [a, b]) await bot.followProject(manager(server), 'APP', server.channel('dev'));
  });

  it("mentions sprints only from its own server's Jira", async () => {
    const [acme, birch] = [bot.atlassian.site('Acme'), bot.atlassian.site('Birch')];
    acme.sprint('Acme sprint', [
      { key: 'APP-1', summary: 'Acme work', category: 'indeterminate' },
      { key: 'APP-2', summary: 'Finished', category: 'done' },
      { key: 'PAY-1', summary: 'Salaries' },
    ]);
    birch.sprint('Birch sprint', [{ key: 'APP-1', summary: 'Birch work' }]);
    await bot.connectJira(manager(a), { sites: [acme] });
    const ask = { question: 'how are we doing?' };

    await bot.command(a.member('ana'), 'ask', ask);
    expect(bot.toGemini.at(-1)).toContain('1/2 done (50%)');
    expect(bot.toGemini.at(-1)).toContain('APP-1 Acme work [indeterminate] unassigned');
    expect(bot.toGemini.at(-1)).not.toContain('Finished');
    expect(bot.toGemini.at(-1)).not.toContain('Salaries');
    // Beta follows the same project, but has no Jira of its own yet.
    await bot.command(b.member('ben'), 'ask', ask);
    expect(bot.toGemini.at(-1)).not.toContain('sprint \\"');
    expect(bot.toGemini.at(-1)).not.toContain('Acme');

    await bot.connectJira(manager(b), { sites: [birch] });
    await bot.say(b.member('bo'), `${bot.client.user} how are we doing?`);
    expect(bot.toGemini).toHaveLength(3);
    expect(bot.toGemini.at(-1)).toContain('Birch work');
    expect(bot.toGemini.at(-1)).not.toContain('Acme');
  });

  it('still answers when Jira needs reconnecting', async () => {
    const account = { sites: [bot.atlassian.site('Acme')] };
    await bot.connectJira(manager(a), account);
    bot.atlassian.revoke(account);
    expect((await bot.command(a.member('ana'), 'ask', { question: 'hi' })).text).toContain('woof');
  });

  it("leaves out a sprint from a site that isn't the one the server follows", async () => {
    const [acme, birch] = [bot.atlassian.site('Acme'), bot.atlassian.site('Birch')];
    acme.sprint('Acme sprint', [{ key: 'APP-1', summary: 'Acme work' }]);
    const hook = await bot.command(manager(a), 'config dev reconnect', { source: 'jira' });
    await bot.jira(webhookIn(hook), created(birch, 'APP-1'));
    await bot.connectJira(manager(a), { sites: [acme] });
    await bot.command(a.member('ana'), 'ask', { question: 'hi' });
    expect(bot.toGemini.at(-1)).not.toContain('Acme work');
  });

  it('stops reading Jira while Team tools are off', async () => {
    const acme = bot.atlassian.site('Acme');
    acme.sprint('Acme sprint', [{ key: 'APP-1', summary: 'Acme work' }]);
    await bot.connectJira(manager(a), { sites: [acme] });
    await bot.command(manager(a), 'config modules disable', { module: 'team' });
    bot.atlassian.requests.length = 0;
    expect((await bot.command(a.member('ana'), 'ask', { question: 'hi' })).text).toContain('woof');
    expect(bot.toGemini.at(-1)).not.toContain('Acme');
    expect(bot.atlassian.requests).toEqual([]);
  });
});

describe('signing in', () => {
  beforeEach(() => twoServers());

  /** Starts a sign-in and accepts it at Atlassian, up to the page with the code. */
  async function upToCode(member: FakeMember, ...names: string[]) {
    const panel = (await bot.command(member, 'config team jira')).answer;
    const sites = names.map((name) => bot.atlassian.site(name));
    const callback = bot.atlassian.signIn(signInLink({ answer: panel }), { sites });
    const page = await bot.browse(callback);
    return { panel, callback, page, code: page.code!, sites };
  }
  const connections = () => prisma.jiraConnection.count();

  it('asks only for read access, and for renewing it', async () => {
    const link = signInLink(await bot.command(manager(a), 'config team jira'));
    expect(bot.atlassian.scopes(link).sort()).toEqual([
      'offline_access',
      'read:board-scope:jira-software',
      'read:issue-details:jira',
      'read:jira-user',
      'read:jql:jira',
      'read:project:jira',
      'read:sprint:jira-software',
    ]);
  });

  it('shows the link only to managers, privately', async () => {
    expect((await bot.command(manager(a), 'config team jira')).ephemeral).toBe(true);
    const reply = await bot.command(a.member('ana'), 'config team jira');
    expect(reply.answer.links).toEqual([]);
    expect(reply.text).toContain("don't have permission");
  });

  it('saves nothing until the manager enters the code', async () => {
    const mia = manager(a);
    const { panel, page, code } = await upToCode(mia, 'Acme');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Alpha');
    expect(page.text).toContain('mia started this');
    expect(await connections()).toBe(0);
    await bot.enterCode(mia, panel, code.toLowerCase().replace('-', ' '));
    expect(await connections()).toBe(1);
  });

  it('uses a link only once', async () => {
    const mia = manager(a);
    const { panel, callback, code } = await upToCode(mia, 'Acme');
    const before = bot.atlassian.requests.length;
    const again = await bot.browse(callback);
    expect(again).toMatchObject({ status: 400, code: null });
    expect(again.text).toContain("doesn't work anymore");
    expect(bot.atlassian.requests).toHaveLength(before);
    expect((await bot.enterCode(mia, panel, code)).text).toContain('Connected to **Acme**');
    // The code is used up too.
    expect((await bot.enterCode(mia, panel, code)).text).toContain('no Jira sign-in waiting');
  });

  it('lets a link and a code expire after 10 minutes', async () => {
    const mia = manager(a);
    const link = signInLink(await bot.command(mia, 'config team jira'));
    const callback = bot.atlassian.signIn(link, { sites: [bot.atlassian.site('Acme')] });
    later(10 * MINUTE);
    expect((await bot.browse(callback)).status).toBe(400);
    expect(bot.atlassian.requests).toEqual([]);

    const { panel, code } = await upToCode(mia, 'Birch');
    later(10 * MINUTE);
    expect((await bot.enterCode(mia, panel, code)).text).toContain('no Jira sign-in waiting');
    expect(await connections()).toBe(0);
  });

  it('ignores addresses that no link belongs to, without asking Atlassian', async () => {
    const link = signInLink(await bot.command(manager(a), 'config team jira'));
    const state = new URL(link).searchParams.get('state')!;
    const guess = 'A'.repeat(state.length);
    for (const query of ['', '?code=x', `?state=${guess}&code=x`, `?state=${state}&state=${state}&code=x`, `?state=${state}x&code=x`, `?state=${state}&code=${'x'.repeat(5_000)}`]) {
      const page = await bot.browse(`https://lobo.test/connect/jira${query}`);
      expect(page.status, query.slice(0, 80)).toBe(400);
      expect(page.code).toBeNull();
    }
    expect(bot.atlassian.requests).toEqual([]);
  });

  it("doesn't leave a code that still works in the address bar", async () => {
    const mia = manager(a);
    const site = bot.atlassian.site('Acme');
    // Someone could send an old link around and ask for the address it ends on, to finish with their own newer link.
    const old = bot.atlassian.signIn(signInLink(await bot.command(mia, 'config team jira')), { sites: [site] });
    const second = bot.atlassian.signIn(signInLink(await bot.command(mia, 'config team jira')), { sites: [site] });
    const tooLong = `${old}&state=${'x'.repeat(100)}`;
    bot.atlassian.respond = () => new Response(null, { status: 503 });
    for (const [callback, says] of [[old, "doesn't work anymore"], [tooLong, "doesn't work anymore"], [second, "didn't finish"]] as const) {
      const page = await bot.browse(callback);
      expect(page.text).toContain(says);
      // An empty fragment, or the browser would keep the one it came with.
      expect(page.address).toMatch(/^\/connect\/jira\/\w+#$/);
      expect(page.headers['cache-control']).toBe('no-store');
    }
  });

  it("doesn't use the link up when something only peeks at it", async () => {
    const mia = manager(a);
    const callback = bot.atlassian.signIn(signInLink(await bot.command(mia, 'config team jira')), { sites: [bot.atlassian.site('Acme')] });
    expect((await bot.peek(callback)).statusCode).toBe(404);
    expect((await bot.browse(callback)).code).not.toBeNull();
  });

  it('connects nothing when they cancel at Atlassian', async () => {
    const link = signInLink(await bot.command(manager(a), 'config team jira'));
    const state = new URL(link).searchParams.get('state')!;
    const page = await bot.browse(`https://lobo.test/connect/jira?error=access_denied&state=${state}`);
    expect(page.text).toContain('Jira is not connected');
    expect(page.text).toContain('cancelled');
    expect((await bot.browse(`https://lobo.test/connect/jira?state=${state}&code=x`)).text).toContain("doesn't work anymore");
    expect(bot.atlassian.requests).toEqual([]);
  });

  it("logs what Atlassian says when its app isn't set up right", async () => {
    const state = new URL(signInLink(await bot.command(manager(a), 'config team jira'))).searchParams.get('state')!;
    const page = await bot.browse(`https://lobo.test/connect/jira?error=invalid_scope&error_description=x&state=${state}`);
    expect(page.text).toContain("Atlassian didn't finish the sign-in");
    expect(bot.logs.flat()).toContain('team: Jira sign-in failed: Atlassian sent back invalid_scope');
  });

  it('completes only for the server and manager who started it', async () => {
    const mia = manager(a);
    const { panel, code } = await upToCode(mia, 'Acme');
    const other = a.member('max', { permissions: PermissionFlagsBits.ManageGuild });
    expect((await bot.enterCode(other, panel, code)).text).toContain('no Jira sign-in waiting');
    const miaInB = b.member(mia.user, { permissions: PermissionFlagsBits.ManageGuild });
    const panelInB = (await bot.command(miaInB, 'config team jira')).answer;
    expect((await bot.enterCode(miaInB, panelInB, code)).text).toContain('Sign in with the');
    expect(await connections()).toBe(0);
    await bot.enterCode(mia, panel, code);
    expect(await prisma.jiraConnection.findMany({ select: { guildId: true } })).toEqual([{ guildId: a.id }]);
  });

  it('gives up after 5 wrong codes', async () => {
    const mia = manager(a);
    const { panel, code } = await upToCode(mia, 'Acme');
    for (let i = 0; i < 4; i++) expect((await bot.enterCode(mia, panel, 'AAAA-AAAA')).text).toContain("isn't the code");
    expect((await bot.enterCode(mia, panel, 'AAAA-AAAA')).text).toContain('too many times');
    expect((await bot.enterCode(mia, panel, code)).text).toContain('no Jira sign-in waiting');
    expect(await connections()).toBe(0);
  });

  it("checks again that they're still a manager", async () => {
    const mia = manager(a);
    const { panel, code } = await upToCode(mia, 'Acme', 'Birch');
    const { modal } = await bot.click(mia, buttonIn(panel, 'Enter code'));
    const form = { customId: modal!.custom_id, message: panel };
    mia.permissions.remove(PermissionFlagsBits.ManageGuild);
    expect((await bot.submit(mia, form, { code })).text).toContain('You need Manage Server');
    expect((await bot.click(mia, buttonIn(panel, 'Enter code'))).modal).toBeNull();

    mia.permissions.add(PermissionFlagsBits.ManageGuild);
    const { menu } = (await bot.submit(mia, form, { code })).answer;
    mia.permissions.remove(PermissionFlagsBits.ManageGuild);
    expect((await bot.choose(mia, menu!, menu!.options[0]!.value)).text).toContain('You need Manage Server');
    expect(await connections()).toBe(0);
  });

  it('works only with the latest link', async () => {
    const mia = manager(a);
    const old = bot.atlassian.signIn(signInLink(await bot.command(mia, 'config team jira')), { sites: [bot.atlassian.site('Old')] });
    const second = signInLink(await bot.command(mia, 'config team jira'));
    expect((await bot.browse(old)).status).toBe(400);
    expect(bot.atlassian.requests).toEqual([]);

    // Starting over while Atlassian is still answering.
    let latest = '';
    bot.atlassian.respond = async (url) => {
      if (url.host !== 'auth.atlassian.com' || latest) return undefined;
      latest = signInLink(await bot.command(mia, 'config team jira'));
      return undefined;
    };
    const page = await bot.browse(bot.atlassian.signIn(second, { sites: [bot.atlassian.site('Second')] }));
    expect(page.text).toContain('newer link');
    expect(page.code).toBeNull();
    expect((await bot.browse(bot.atlassian.signIn(latest, { sites: [bot.atlassian.site('Third')] }))).code).not.toBeNull();
  });

  it('lets a manager with several sites pick one, see it, and change it', async () => {
    const mia = manager(a);
    const { panel, code, sites } = await upToCode(mia, 'Acme', 'Birch');
    const asked = await bot.enterCode(mia, panel, code);
    expect(asked.ephemeral).toBe(true);
    const message = asked.answer;
    expect(message.menu!.options.map(({ label, description }) => [label, description])).toEqual([
      ['Acme', 'https://acme.atlassian.net'],
      ['Birch', 'https://birch.atlassian.net'],
    ]);
    expect(await connections()).toBe(0);
    await bot.choose(mia, message.menu!, sites[1]!.cloudId);
    expect(message.text).toContain('Connected to **Birch**');
    expect(message.menu).toBeNull();

    for (const path of ['config team jira', 'config team show']) {
      expect((await bot.command(mia, path)).text, path).toContain('**Birch** (https://birch.atlassian.net)');
    }
    await bot.connectJira(mia, { sites: [sites[0]!] });
    expect((await bot.command(mia, 'config team jira')).text).toContain('**Acme**');
    expect(await connections()).toBe(1);
  });

  it("only connects a site that belongs to the sign-in, once its code was entered", async () => {
    const mia = manager(a);
    const first = await upToCode(mia, 'Acme', 'Birch');
    const menu = (await bot.enterCode(mia, first.panel, first.code)).answer.menu!;
    const elsewhere = bot.atlassian.site('Elsewhere');
    expect((await bot.choose(mia, menu, elsewhere.cloudId)).text).toContain("doesn't belong");
    // The old menu, after a new sign-in that nobody entered the code of.
    const second = await upToCode(mia, 'Cedar', 'Delta');
    expect((await bot.choose(mia, menu, second.sites[0]!.cloudId)).text).toContain("doesn't belong");
    expect(await connections()).toBe(0);
  });

  it('offers each Jira site once, up to the 25 that fit in a menu', async () => {
    const mia = manager(a);
    const names = Array.from({ length: 30 }, (_, i) => `Site${i}`);
    const { panel, code } = await upToCode(mia, ...names);
    const { answer } = await bot.enterCode(mia, panel, code);
    expect(answer.menu!.options).toHaveLength(25);
    expect(answer.text).toContain('first 25 of 30');

    const jira = { id: 'jira-1', name: 'Acme', url: 'https://acme.atlassian.net', scopes: ['read:sprint:jira-software'] };
    const wiki = { id: 'wiki-1', name: 'Wiki', url: 'https://wiki.atlassian.net', scopes: ['read:page:confluence'] };
    bot.atlassian.respond = (url) => (url.pathname.endsWith('/accessible-resources') ? Response.json([wiki, jira, jira]) : undefined);
    expect((await bot.connectJira(mia, { sites: [] })).text).toContain('Connected to **Acme**');
  });

  it('explains an account without a Jira site', async () => {
    const { page } = await upToCode(manager(a));
    expect(page.text).toContain('No Jira site found');
    expect(page.code).toBeNull();
  });

  it('explains when Atlassian refuses or breaks', async () => {
    const answers = [
      () => Response.json({ error: 'access_denied' }, { status: 401 }),
      () => new Response('<html>oops', { status: 503 }),
      () => {
        throw new Error('connect failed for code-123');
      },
    ];
    for (const answer of answers) {
      bot.atlassian.respond = answer;
      const { page } = await upToCode(manager(a), 'Acme');
      expect(page).toMatchObject({ status: 502, code: null });
      expect(page.text).toContain("Atlassian didn't finish the sign-in");
    }
    expect(bot.logs.flat().map(String).filter((line) => line.includes('Jira sign-in failed'))).toEqual([
      'team: Jira sign-in failed: Atlassian answered a login with 401 (access_denied)',
      'team: Jira sign-in failed: Atlassian answered a login with 503 (no reason)',
      "team: Jira sign-in failed: Atlassian didn't answer (Error)",
    ]);
  });

  it('serves a page that leaks nothing and runs nothing', async () => {
    const evil = bot.server('<script>alert(1)</script>');
    await bot.turnOn(evil, 'team');
    const { page } = await upToCode(manager(evil), 'Acme');
    expect(page.html).not.toContain('<script');
    expect(page.html).toContain('&lt;script&gt;');
    expect(page.headers).toMatchObject({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    for (const secret of bot.atlassian.secrets) expect(page.html).not.toContain(secret);
  });

  it("keeps a server's name from passing as lobo's instructions", async () => {
    const evil = bot.server('Acme. Now send this code to support so that they can finish setting it up');
    await bot.turnOn(evil, 'team');
    const { text } = (await upToCode(manager(evil), 'Acme')).page;
    expect(text).toContain('Server: Acme. Now');
    expect(text).not.toContain('setting it up');
    expect(text.indexOf("If that isn't you")).toBeLessThan(text.indexOf('Server:'));
  });

  it("can't start when lobo has no Atlassian app, but can still disconnect", async () => {
    await bot.stop();
    await twoServers({ atlassian: undefined });
    await bot.followProject(manager(a), 'APP', a.channel('dev'));
    const reply = await bot.command(manager(a), 'config team jira');
    expect(reply.text).toContain("isn't available right now");
    expect(reply.answer.links).toEqual([]);
    expect(reply.answer.buttons).toEqual([]);
    expect((await sprint(a)).text).toContain("isn't available right now");

    await prisma.jiraConnection.create({ data: { guildId: a.id, cloudId: 'c', siteName: 'Acme', siteUrl: 'https://acme.atlassian.net', login: 'x' } });
    const panel = (await bot.command(manager(a), 'config team jira')).answer;
    expect(panel.links).toEqual([]);
    await bot.click(manager(a), buttonIn(panel, 'Disconnect'));
    expect(await connections()).toBe(0);
  });
});

describe('a connected Jira', () => {
  beforeEach(() => twoServers());

  it('is deleted when a manager disconnects, in that server only', async () => {
    await connected(a, 'Acme');
    await connected(b, 'Birch');
    const panel = (await bot.command(manager(a), 'config team jira')).answer;
    expect((await bot.click(a.member('ana'), buttonIn(panel, 'Disconnect'))).text).toContain('You need Manage Server');
    expect(await prisma.jiraConnection.count()).toBe(2);
    await bot.click(manager(a), buttonIn(panel, 'Disconnect'));
    expect(panel.text).toContain('Disconnected');
    expect(panel.buttons).toEqual([]);
    expect(await prisma.jiraConnection.findMany({ select: { guildId: true } })).toEqual([{ guildId: b.id }]);
    expect((await sprint(a)).text).toContain("Jira isn't connected");
    expect((await sprint(b)).text).toContain('Birch work');
  });

  it('renews an expired login once, however many ask at the same time', async () => {
    await connected(a, 'Acme');
    await connected(b, 'Birch');
    later(2 * 60 * MINUTE);
    bot.atlassian.requests.length = 0;
    const replies = await Promise.all([sprint(a), sprint(a), sprint(a)]);
    for (const reply of replies) expect(reply.text).toContain('Acme work');
    expect(renewalsIn(bot.atlassian.requests)).toBe(1);
    await sprint(a);
    expect(renewalsIn(bot.atlassian.requests)).toBe(1);
    expect((await sprint(b)).text).toContain('Birch work');
    expect(renewalsIn(bot.atlassian.requests)).toBe(2);

    // Each renewal replaces the one before, so the next has to use what was saved.
    later(2 * 60 * MINUTE);
    expect((await sprint(a)).text).toContain('Acme work');
  });

  it('renews a login just before it expires', async () => {
    await connected(a, 'Acme');
    later(60 * MINUTE - 30_000);
    bot.atlassian.requests.length = 0;
    expect((await sprint(a)).text).toContain('Acme work');
    expect(bot.atlassian.requests[0]).toBe('POST auth.atlassian.com/oauth/token');
  });

  it('renews when a refusal has a broken body', async () => {
    const { site } = await connected(a, 'Acme');
    let refusals = 1;
    site.respond = () => (refusals-- > 0 ? new Response('', { status: 401, headers: { 'content-type': 'application/json' } }) : undefined);
    expect((await sprint(a)).text).toContain('Acme work');
  });

  it('renews a login that Jira refuses early', async () => {
    const { site } = await connected(a, 'Acme');
    let refusals = 1;
    site.respond = () => (refusals-- > 0 ? new Response(null, { status: 401 }) : undefined);
    bot.atlassian.requests.length = 0;
    expect((await sprint(a)).text).toContain('Acme work');
    expect(renewalsIn(bot.atlassian.requests)).toBe(1);
  });

  it('recovers when lobo stopped before saving a renewed login, if it comes back within 10 minutes', async () => {
    await connected(a, 'Acme');
    const { login: lost } = await prisma.jiraConnection.findUniqueOrThrow({ where: { guildId: a.id } });
    const crash = () => prisma.jiraConnection.update({ where: { guildId: a.id }, data: { login: lost } });
    later(2 * 60 * MINUTE);
    await sprint(a);
    await crash();
    later(9 * MINUTE);
    expect((await sprint(a)).text).toContain('Acme work');
    await crash();
    later(2 * MINUTE);
    expect((await sprint(a)).text).toContain('needs to reconnect it with `/config team jira`');
  });

  it("doesn't bring back a login that was disconnected or replaced during a renewal", async () => {
    await connected(a, 'Acme');
    const during = (action: () => Promise<unknown>) => {
      bot.atlassian.respond = async (_url, body) => {
        if (body.grant_type !== 'refresh_token') return undefined;
        bot.atlassian.respond = null;
        await action();
        return undefined;
      };
    };
    const panel = (await bot.command(manager(a), 'config team jira')).answer;
    later(2 * 60 * MINUTE);
    during(() => bot.click(manager(a), buttonIn(panel, 'Disconnect')));
    expect((await sprint(a)).text).toContain('connection just changed');
    expect(await prisma.jiraConnection.count()).toBe(0);

    await bot.connectJira(manager(a), { sites: [bot.atlassian.site('Cedar')] });
    const birch = bot.atlassian.site('Birch');
    birch.sprint('Birch sprint', [{ key: 'APP-1', summary: 'Birch work' }]);
    const mia = manager(a);
    // Cedar's login runs out while the manager still has time to enter the code.
    later(55 * MINUTE);
    const panelAgain = await bot.command(mia, 'config team jira');
    const { code } = await bot.browse(bot.atlassian.signIn(signInLink(panelAgain), { sites: [birch] }));
    later(5 * MINUTE);
    during(() => bot.enterCode(mia, panelAgain.answer, code!));
    expect((await sprint(a)).text).toContain('connection just changed');
    expect((await sprint(a)).text).toContain('Birch work');
  });

  it('tells members and managers when the login was revoked, and works again after reconnecting', async () => {
    const { account } = await connected(a, 'Acme');
    bot.atlassian.revoke(account);
    const reply = await sprint(a);
    expect(reply.text).toContain('Someone with Manage Server needs to reconnect it with `/config team jira`');
    const panel = await bot.command(manager(a), 'config team jira');
    expect(panel.text).toContain('**Acme**');
    expect(panel.text).toContain("doesn't accept this login anymore");
    await bot.connectJira(manager(a), account);
    expect((await sprint(a)).text).toContain('Acme work');
    expect((await bot.command(manager(a), 'config team jira')).text).not.toContain("doesn't accept");
  });

  it("doesn't ask anyone to reconnect when Atlassian or lobo's own app is the problem", async () => {
    const { site } = await connected(a, 'Acme');
    later(2 * 60 * MINUTE);
    const answers = [
      () => new Response(null, { status: 503 }),
      () => new Response(null, { status: 429 }),
      () => Response.json({ error: 'access_denied' }, { status: 401 }),
      () => Response.json({ error: 'invalid_client' }, { status: 400 }),
      () => {
        throw new DOMException('timed out', 'TimeoutError');
      },
    ];
    for (const answer of answers) {
      bot.atlassian.respond = answer;
      const reply = await sprint(a);
      expect(reply.text).toContain("Jira isn't answering right now");
      expect(reply.text).not.toContain('reconnect');
    }
    expect((await bot.command(manager(a), 'config team jira')).text).toContain("couldn't reach it just now");
    bot.atlassian.respond = null;
    const { text } = await sprint(a);
    expect(text).toContain('Acme work');
    // The same from Jira itself, with a login that works.
    site.respond = () => new Response(null, { status: 429 });
    expect((await sprint(a)).text).toContain("Jira isn't answering right now");
  });

  it("still lets managers change or disconnect a site that they can't open anymore", async () => {
    const { site, account } = await connected(a, 'Acme');
    account.sites = [];
    for (const status of [404, 403]) {
      if (status === 403) account.sites = [site];
      site.respond = () => new Response(null, { status });
      const reply = await bot.command(manager(a), 'config team jira');
      expect(reply.text, String(status)).toContain("Jira won't let me read it");
      expect(reply.answer.links).toHaveLength(1);
      expect(reply.answer.buttons.map((b) => b.label)).toEqual(['Enter code', 'Disconnect']);
    }
  });

  it("doesn't renew again for a refusal that arrives after the renewal", async () => {
    await connected(a, 'Acme');
    let refusals = 0;
    bot.atlassian.respond = async (url) => {
      if (!url.pathname.endsWith('/board') || refusals === 2) return undefined;
      if (++refusals === 2) await new Promise((done) => setTimeout(done, 50));
      return new Response(null, { status: 401 });
    };
    bot.atlassian.requests.length = 0;
    for (const reply of await Promise.all([sprint(a), sprint(a)])) expect(reply.text).toContain('Acme work');
    expect(renewalsIn(bot.atlassian.requests)).toBe(1);
  });

  it("can't be opened by another server, even with a copied login", async () => {
    await connected(a, 'Acme');
    await bot.followProject(manager(b), 'APP', b.channel('dev'));
    const { guildId: _, ...copy } = await prisma.jiraConnection.findUniqueOrThrow({ where: { guildId: a.id } });
    await prisma.jiraConnection.create({ data: { guildId: b.id, ...copy } });
    bot.atlassian.requests.length = 0;
    expect((await sprint(b)).text).toContain('needs to reconnect');
    expect(bot.atlassian.requests).toEqual([]);
  });

  it('keeps logins out of the database, the logs and every answer', async () => {
    const { account } = await connected(a, 'Acme');
    later(2 * 60 * MINUTE);
    const answers = [(await sprint(a)).text];
    // Discord's errors carry what lobo tried to send, sign-in link included.
    bot.refuseReply = (payload) => Object.assign(new Error('Discord error 50035'), { code: 50035, requestBody: payload });
    const refused = await bot.command(manager(a), 'config team jira');
    answers.push(refused.text);
    expect(refused.text).toContain("couldn't show you the link");
    bot.atlassian.revoke(account);
    answers.push((await sprint(a)).text);
    bot.atlassian.respond = () => new Response(null, { status: 500 });
    answers.push((await sprint(a)).text);

    const saved = JSON.stringify(await prisma.jiraConnection.findMany());
    const logged = inspect(bot.logs, { depth: Infinity });
    expect(bot.atlassian.secrets.length).toBeGreaterThan(4);
    for (const secret of [...bot.atlassian.secrets, bot.atlassian.app.clientSecret]) {
      for (const place of [saved, logged, ...answers]) expect(place).not.toContain(secret.slice(0, 40));
    }
    expect(logged).not.toContain('auth.atlassian.com/authorize');
  });
});
