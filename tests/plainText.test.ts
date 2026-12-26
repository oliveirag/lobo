import { PermissionFlagsBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    ['> A quote', '\\> A quote'],
    ['>>> A quote', '\\>>> A quote'],
    ['v1.2.0', 'v1.2.0'],
    ['1.2.0', '1.2.0'],
    ['#1 release', '#1 release'],
    ['One\n# Two', 'One # Two'],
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
