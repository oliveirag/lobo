import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import type { FakeIssue, FakeJiraSite } from './atlassian.js';
import { startBot, type TestBot } from './bot.js';
import type { FakeServer } from './discord.js';

// Whoever can name an issue, a pull request or a commit writes text that lobo posts.
// The expected posts are written out in full: Discord shows the character after a backslash as it is.

const LINK = '[sign in here](https://example.com)';
const SHOWN = '\\[sign in here\\](https\\://example.com)';

const manager = (server: FakeServer) => server.member('mia', { permissions: PermissionFlagsBits.ManageGuild });

describe('text from GitHub in feed posts', () => {
  let bot: TestBot;
  let a: FakeServer;

  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    await bot.turnOn(a, 'dev');
  });
  afterEach(() => bot.stop());

  /** What lobo posts for one GitHub delivery. */
  async function posted(event: string, payload: object) {
    const hook = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    expect((await bot.github(hook, event, payload)).statusCode).toBe(202);
    await bot.runDueJobs();
    const [embed] = a.channel('dev').sent.at(-1)!.embeds;
    return embed!;
  }

  it.each([
    ['a disguised link', LINK, SHOWN],
    ['two disguised links', '[a](https://x.io) [b](https://y.io)', '\\[a\\](https\\://x.io) \\[b\\](https\\://y.io)'],
    ['a bare link', 'see https://example.com', 'see https\\://example.com'],
    ['a link in angle brackets', '<https://example.com>', '\\<https\\://example.com>'],
    ['mentions', '<@123> <@&1> <#2> @everyone', '\\<\\@123> \\<\\@&1> \\<#2> \\@everyone'],
    ['a timestamp, an emoji and a command', '<t:1:R> <:a:1> </ask:1>', '\\<t\\:1:R> \\<\\:a:1> \\</ask:1>'],
    ['an emoji code', ':bug: fix', '\\:bug: fix'],
    ['a path in code', 'use std::fmt::Display, a::b, x:://y', 'use std\\:\\:fmt::Display, a::b, x\\:\\://y'],
    ['styles', '**a** __b__ ~~c~~ ||d|| `e`', '\\*\\*a\\*\\* \\_\\_b\\_\\_ \\~\\~c\\~\\~ \\|\\|d\\|\\| \\`e\\`'],
    ['its own backslashes', '\\[a](b) C:\\dir', '\\\\\\[a\\](b) C:\\\\dir'],
    ['an ordinary title', 'fix_user_id in *.ts (#42)', 'fix\\_user\\_id in \\*.ts (#42)'],
    ['an everyday title', "feat(api): don't retry on 404 - closes #7 -> v2.0", "feat(api): don't retry on 404 - closes #7 -> v2.0"],
  ])('shows %s in a pull request title as written', async (_name, title, shown) => {
    expect((await posted('pull_request', opened(title))).title).toBe(`#12 ${shown}`);
  });

  it.each([
    ['# Big news', '\\# Big news'],
    ['## Big news', '\\## Big news'],
    ['-# Small print', '\\-# Small print'],
    ['- One thing', '\\- One thing'],
    ['1. One thing', '1\\. One thing'],
    ['#', '\\#'],
    ['-', '\\-'],
    ['> A quote', '\\> A quote'],
    ['>>> A quote', '\\>>> A quote'],
    ['v1.2.0', 'v1.2.0'],
    ['1.2.0', '1.2.0'],
    ['#1 release', '#1 release'],
    ['One\n# Two', 'One # Two'],
    ['One\r# Two\u2028# Three\u2029# Four', 'One # Two # Three # Four'],
    ['Ship\u202e gnp.exe', 'Ship gnp.exe'],
  ])('shows the release name %j as written', async (name, shown) => {
    expect((await posted('release', release(name))).title).toBe(shown);
  });

  it('posts a release whose name has nothing to see in it', async () => {
    const embed = await posted('release', release('\u202e'));
    expect(embed.title).toBeUndefined();
    expect(embed.author?.name).toBe('Release published · o/r');
  });

  it('cuts a long title without leaving half an escape or half an emoji', async () => {
    const styled = await posted('pull_request', opened(`${'a'.repeat(200)}${'*'.repeat(100)}`));
    // "#12 " and 200 letters leave room for 25 escaped stars and the dots.
    expect(styled.title).toBe(`#12 ${'a'.repeat(200)}${'\\*'.repeat(25)}…`);
    const link = await posted('pull_request', opened(`${'a'.repeat(230)}${LINK}`));
    expect(link.title).toBe(`#12 ${'a'.repeat(230)}\\[sign in here\\](http…`);
    const emoji = await posted('pull_request', opened('😀'.repeat(200)));
    expect(emoji.title).toBe(`#12 ${'😀'.repeat(125)}…`);
  });

  it('shows commit messages as written, next to links that work', async () => {
    const embed = await posted('push', push([LINK, '# Big\n\nmore', '<@123> @everyone', '']));
    expect(embed.description).toBe(
      [
        `[\`a000000\`](https://github.com/o/r/commit/a${'0'.repeat(39)}) ${SHOWN}`,
        `[\`a111111\`](https://github.com/o/r/commit/a${'1'.repeat(39)}) \\# Big`,
        `[\`a222222\`](https://github.com/o/r/commit/a${'2'.repeat(39)}) \\<\\@123> \\@everyone`,
        `[\`a333333\`](https://github.com/o/r/commit/a${'3'.repeat(39)})`,
        '**By** gui\\_o · pull to update',
      ].join('\n'),
    );
  });

  it.each([
    ['breaks out of the link', 'https://github.com/) [sign in](https://example.com', '`a000000` One'],
    ['holds a space', 'https://github.com/o r', '`a000000` One'],
    ['is too long to fit', `https://github.com/${'o'.repeat(5_000)}`, '`a000000` One'],
    ["isn't a web page", 'discord://-/channels/1', '`a000000` One'],
  ])('shows a commit without its link when the address %s', async (_name, url, line) => {
    const payload = push(['One']);
    payload.commits[0]!.url = url;
    expect((await posted('push', payload)).description).toBe(`${line}\n**By** gui\\_o · pull to update`);
  });

  it("leaves out a commit number that isn't one", async () => {
    const payload = push(['One']);
    payload.commits[0]!.id = '`[x](';
    expect((await posted('push', payload)).description).toBe('One\n**By** gui\\_o · pull to update');
    const run = await posted('workflow_run', failedRun('main', 'One', '`[x]('));
    expect(run.description).toBe('**Branch** main\n**Commit** One\n**By** gui\\_o');
  });

  it("shows a failed run's branch and commit as written", async () => {
    const embed = await posted('workflow_run', failedRun('fix/__init__-@here', `${LINK}\nmore`));
    expect(embed.description).toBe(
      [
        '**Branch** fix/\\_\\_init\\_\\_-\\@here',
        `**Commit** [\`abcdef0\`](https://github.com/o/r/commit/abcdef0123) ${SHOWN}`,
        '**By** gui\\_o',
      ].join('\n'),
    );
  });

  it('shows the names and branches of a pull request as written', async () => {
    const pr = { ...pullRequest('Fix'), user: { login: '_gui_' }, base: { ref: '*main*' } };
    const about = (action: string, extra: object = {}) => posted('pull_request', { action, repository, pull_request: pr, ...extra });
    expect((await about('opened')).description).toBe('\\_gui\\_ wants to merge into \\*main\\*');
    Object.assign(pr, { merged: true, merged_by: { login: 'dependabot[bot]' } });
    expect((await about('closed')).description).toBe('Merged into \\*main\\* by dependabot\\[bot\\]');
    expect((await about('review_requested', { requested_reviewer: { login: '@here' } })).description).toBe('\\_gui\\_ asked \\@here for a review');
    expect((await about('review_requested', { requested_team: { name: LINK } })).description).toBe(`\\_gui\\_ asked team ${SHOWN} for a review`);
  });

  it('shows the start of a review as written, in a quote', async () => {
    expect((await posted('pull_request_review', review('approved', `${LINK}\nmore`))).description).toBe(`Approved by \\_ana\\_\n> ${SHOWN}`);
    expect((await posted('pull_request_review', review('changes_requested', '```js'))).description).toBe('\\_ana\\_ requested changes\n> \\`\\`\\`js');
    expect((await posted('pull_request_review', review('approved', '# Big'))).description).toBe('Approved by \\_ana\\_\n> \\# Big');
    expect((await posted('pull_request_review', review('approved', '\u202e'))).description).toBe('Approved by \\_ana\\_');
  });

  it("shows a release's tag as written", async () => {
    const payload = release('One');
    payload.release.tag_name = 'v1_beta_2';
    expect((await posted('release', payload)).description).toBe('Tagged v1\\_beta\\_2');
  });

  it('shows all of a post saved by an older version as written', async () => {
    const hook = await bot.followRepo(manager(a), 'o/r', a.channel('dev'));
    await bot.github(hook, 'pull_request_review', review('approved', 'Nice'));
    // Details used to be saved the way they came, and nothing in the job said so.
    const old = await prisma.job.findFirstOrThrow({ where: { type: 'dev.notify' } });
    const { feedEventId, channelId } = JSON.parse(old.payload) as { feedEventId: number; channelId: string };
    await prisma.job.update({ where: { id: old.id }, data: { payload: JSON.stringify({ feedEventId, channelId }) } });
    await prisma.feedEvent.update({ where: { id: feedEventId }, data: { detail: `Approved by ana\n> ${LINK}\n# Big` } });
    await bot.runDueJobs();
    expect(a.channel('dev').sent.at(-1)!.embeds[0]!.description).toBe(`Approved by ana\n\\> ${SHOWN}\n\\# Big`);
  });

  it('posts the longest texts with every line and link whole', async () => {
    const long = '*'.repeat(10_000);
    const payload = { ...push(Array.from({ length: 9 }, () => long)), sender: { login: long } };
    const lines = (await posted('push', payload)).description!.split('\n');
    expect(lines).toHaveLength(7);
    for (const line of lines.slice(0, 5)) expect(line).toMatch(/^\[`a\d{6}`\]\(https:\/\/github\.com\/o\/r\/commit\/a\d{39}\) (\\\*)+…$/);
    expect(lines[5]).toBe('…and 4 more');
    expect(lines[6]).toMatch(/^\*\*By\*\* (\\\*)+… · pull to update$/);

    const quote = (await posted('pull_request_review', review('approved', long))).description!;
    expect(quote).toMatch(/^Approved by \\_ana\\_\n> (\\\*){1000,}…$/);
  });
});

describe('text from Jira in feed posts', () => {
  let bot: TestBot;
  let a: FakeServer;

  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    await bot.turnOn(a, 'dev');
  });
  afterEach(() => bot.stop());

  async function posted(payload: object) {
    const hook = await bot.followProject(manager(a), 'APP', a.channel('dev'));
    expect((await bot.jira(hook, payload)).statusCode).toBe(202);
    await bot.runDueJobs();
    const [embed] = a.channel('dev').sent.at(-1)!.embeds;
    return embed!;
  }

  it('shows a new issue as written', async () => {
    const embed = await posted(jiraIssue('jira:issue_created'));
    expect(embed.title).toBe(`APP-1 ${SHOWN}`);
    expect(embed.url).toBe('https://acme.atlassian.net/browse/APP-1');
    expect(embed.description).toBe('\\*Bug\\* created by \\<\\@123>');
  });

  it('shows statuses and people as written', async () => {
    const moved = await posted(jiraIssue('jira:issue_updated', { field: 'status', fromString: '__To do__', toString: LINK }));
    expect(moved.description).toBe(`\\_\\_To do\\_\\_ → ${SHOWN}`);
    const given = await posted(jiraIssue('jira:issue_updated', { field: 'assignee', fromString: null, toString: '@everyone' }));
    expect(given.description).toBe('Assigned to \\@everyone');
  });
});

describe('text from Jira in /sprint', () => {
  let bot: TestBot;
  let a: FakeServer;
  let acme: FakeJiraSite;

  beforeEach(async () => {
    bot = await startBot();
    a = bot.server('Alpha');
    for (const module of ['dev', 'team'] as const) await bot.turnOn(a, module);
    await bot.followProject(manager(a), 'APP', a.channel('dev'));
    acme = bot.atlassian.site('Acme');
    await bot.connectJira(manager(a), { sites: [acme] });
  });
  afterEach(() => bot.stop());

  async function sprint(name: string, issues: FakeIssue[], goal?: string) {
    acme.board(['APP'], [{ name, goal, issues }]);
    const [embed] = (await bot.command(a.member('ana'), 'sprint')).answer.embeds;
    const fields = Object.fromEntries((embed!.fields ?? []).map((f) => [f.name, f.value]));
    return { title: embed!.title, goal: embed!.description!.split('**Goal** ')[1], fields };
  }

  it('shows issues, people, the name and the goal as written', async () => {
    const issues: FakeIssue[] = [
      { key: 'APP-1', summary: LINK, assignee: '<@123>' },
      { key: 'APP-2', summary: '# Big\n@everyone', category: 'done', assignee: '<@123>' },
      { key: 'APP-3', summary: '||x||', category: 'indeterminate' },
    ];
    expect(await sprint(LINK, issues, `# Ship\r\n\r\n- ${LINK}\n@here`)).toEqual({
      title: `${SHOWN} · APP`,
      goal: `\\# Ship\n\n\\- ${SHOWN}\n\\@here`,
      fields: {
        'To do (1)': `[APP-1](https://acme.atlassian.net/browse/APP-1) ${SHOWN} · \\<\\@123>`,
        'In progress (1)': '[APP-3](https://acme.atlassian.net/browse/APP-3) \\|\\|x\\|\\| · unassigned',
        'Done (1)': '[APP-2](https://acme.atlassian.net/browse/APP-2) \\# Big \\@everyone · \\<\\@123>',
        'By person': '\\<\\@123> 1/2',
      },
    });
  });

  it('keeps the indents in a goal', async () => {
    const { goal } = await sprint('Sprint 1', [{ key: 'APP-1', summary: 'Docs' }], '- Login  \n  - Google\n    # Big\n- Docs');
    expect(goal).toBe('\\- Login\n  \\- Google\n    \\# Big\n\\- Docs');
  });

  it("leaves out a goal and a name with nothing to see in them", async () => {
    const { goal, fields } = await sprint('Sprint 1', [{ key: 'APP-1', summary: 'Docs', assignee: '\u202e' }], '\u202e');
    expect(goal).toBeUndefined();
    expect(fields['By person']).toBe('someone 0/1');
  });

  it('cuts long texts without bringing their Markdown back', async () => {
    const { title, goal, fields } = await sprint('*'.repeat(300), [{ key: 'APP-1', summary: `${'a'.repeat(50)}${LINK}` }], `${'a'.repeat(290)}${LINK}`);
    expect(title).toBe(`${'\\*'.repeat(124)}… · APP`);
    expect(goal).toBe(`${'a'.repeat(290)}\\[sign in …`);
    expect(fields['To do (1)']).toBe(`[APP-1](https://acme.atlassian.net/browse/APP-1) ${'a'.repeat(50)}\\[sign in … · unassigned`);
  });

  it('lists only whole lines and counts the rest', async () => {
    const issues = Array.from({ length: 30 }, (_, i) => ({ key: `APP-${i + 1}`, summary: '*'.repeat(80), assignee: `${i} ${'_'.repeat(80)}` }));
    const { fields } = await sprint('Sprint 1', issues);
    const todo = fields['To do (30)']!.split('\n');
    for (const line of todo.slice(0, -1)) expect(line).toMatch(/^\[APP-\d+\]\(https:\/\/acme\.atlassian\.net\/browse\/APP-\d+\) (\\\*){59}… · \d+ (\\_)+…$/);
    expect(todo.at(-1)).toBe(`…and ${30 - (todo.length - 1)} more`);
    const people = fields['By person']!.split('\n');
    for (const line of people.slice(0, -1)) expect(line).toMatch(/^\d+ (\\_)+… 0\/1$/);
    expect(people.at(-1)).toBe(`…and ${30 - (people.length - 1)} more`);
    for (const value of Object.values(fields)) expect(value.length).toBeLessThanOrEqual(1024);
  });

  it("shows the site's name as written when connecting", async () => {
    acme.name = LINK;
    const { answer } = await bot.connectJira(manager(a), { sites: [acme] });
    expect(answer.embeds[0]!.description).toContain(`**${SHOWN}** (https://acme.atlassian.net)`);
  });
});

const pullRequest = (title: string) => ({
  number: 12,
  title,
  html_url: 'https://github.com/o/r/pull/12',
  user: { login: 'gui' },
  merged: false,
  merged_by: null,
  base: { ref: 'main' },
  draft: false,
});
const repository = { full_name: 'o/r', html_url: 'https://github.com/o/r', default_branch: 'main' };
const opened = (title: string) => ({ action: 'opened', repository, pull_request: pullRequest(title) });
const release = (name: string) => ({
  action: 'published',
  repository,
  release: { tag_name: 'v1', name, html_url: 'https://github.com/o/r/releases/v1', prerelease: false, author: { login: 'gui' } },
});
const push = (messages: string[]) => ({
  ref: 'refs/heads/main',
  compare: 'https://github.com/o/r/compare/a...b',
  repository,
  sender: { login: 'gui_o' },
  commits: messages.map((message, i) => {
    const id = `a${`${i}`.repeat(39)}`;
    return { id, message, url: `https://github.com/o/r/commit/${id}`, distinct: true };
  }),
});
const failedRun = (branch: string, message: string, sha = 'abcdef0123') => ({
  action: 'completed',
  repository,
  workflow_run: {
    name: 'CI',
    head_branch: branch,
    head_sha: sha,
    head_commit: { message },
    conclusion: 'failure',
    html_url: 'https://github.com/o/r/actions/runs/1',
    run_number: 1,
    actor: { login: 'gui_o' },
  },
});
const review = (state: string, body: string) => ({
  action: 'submitted',
  repository,
  pull_request: pullRequest('Fix'),
  review: { state, body, user: { login: '_ana_' }, html_url: 'https://github.com/o/r/pull/12#pullrequestreview-1' },
});
const jiraIssue = (webhookEvent: string, item?: object) => ({
  webhookEvent,
  timestamp: Date.now(),
  user: { accountId: 'mia', displayName: '<@123>' },
  issue: {
    key: 'APP-1',
    self: 'https://acme.atlassian.net/rest/api/2/issue/1',
    fields: { summary: LINK, project: { key: 'APP' }, issuetype: { name: '*Bug*' }, status: { name: 'New', statusCategory: { key: 'new' } } },
  },
  ...(item ? { changelog: { items: [item] } } : {}),
});
