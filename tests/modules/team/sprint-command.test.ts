import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cooldowns } from '../../../src/core/cooldowns.js';
import { handleCommand } from '../../../src/core/dispatch.js';
import { isModuleEnabled, setModuleEnabled } from '../../../src/core/guildConfig.js';
import { buildRegistry, loadModules } from '../../../src/core/loader.js';
import { resetDb } from '../../db.js';
import { asInteraction, fakeInteraction, lastEmbed, silentLog, testEnv } from '../../helpers.js';

const root = fileURLToPath(new URL('../../../src/modules', import.meta.url));
const registry = buildRegistry(await loadModules(root, null));
const jira = { baseUrl: 'https://sd.atlassian.net', email: 'bot@ucf.edu', token: 'secret' };

const issue = (key: string, category: string, name?: string) => ({
  key,
  fields: {
    summary: `Work on ${key}`,
    status: { name: category, statusCategory: { key: category } },
    assignee: name ? { accountId: `id-${name}`, displayName: name } : null,
  },
});

type Page = { issues: ReturnType<typeof issue>[]; nextPageToken?: string | null };

function fakeJira(pages: Record<string, Page>, overrides: { boards?: Response; sprints?: Response } = {}) {
  const tokens: (string | null)[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    switch (pathname) {
      case '/rest/agile/1.0/board':
        return overrides.boards ?? Response.json({ values: [{ id: 9, type: 'scrum' }] });
      case '/rest/agile/1.0/board/9/sprint':
        return overrides.sprints ?? Response.json({ values: [{ id: 31, name: 'Sprint 4' }] });
      case '/rest/agile/1.0/sprint/31/issue':
        return new Response(null, { status: 410 });
      case '/rest/software/1.0/sprint/31/issue': {
        if (searchParams.has('startAt')) return new Response(null, { status: 400 });
        const token = searchParams.get('nextPageToken');
        tokens.push(token);
        const page = pages[token ?? ''];
        return page ? Response.json(page) : new Response(null, { status: 400 });
      }
      default:
        return new Response(null, { status: 404 });
    }
  });
  return tokens;
}

async function runSprint() {
  const i = fakeInteraction({ commandName: 'sprint' });
  Object.assign(i, {
    options: { getString: (name: string) => (name === 'project' ? 'SD' : null) },
    async deferReply() {
      i.deferred = true;
    },
  });
  await handleCommand(asInteraction(i), {
    registry,
    env: testEnv({ jira }),
    cooldowns: new Cooldowns(),
    isModuleEnabled,
    log: silentLog(),
  });
  return lastEmbed(i.editReply);
}

describe('/sprint', () => {
  beforeEach(async () => {
    await resetDb();
    await setModuleEnabled('g1', 'team', true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows issues and assignees from every page of the active sprint', async () => {
    const tokens = fakeJira({
      '': { issues: [issue('SD-1', 'done', 'Ana')], nextPageToken: 'a+b/c=' },
      'a+b/c=': { issues: [issue('SD-2', 'indeterminate', 'Gui')], nextPageToken: 'last' },
      last: { issues: [issue('SD-3', 'new')], nextPageToken: null },
    });

    const reply = await runSprint();
    expect(reply.title).toBe('Sprint 4 · SD');
    expect(reply.description).toContain('1/3 done (33%)');
    expect(reply.fields).toEqual([
      { name: 'To do (1)', value: '[SD-3](https://sd.atlassian.net/browse/SD-3) Work on SD-3 · unassigned' },
      { name: 'In progress (1)', value: '[SD-2](https://sd.atlassian.net/browse/SD-2) Work on SD-2 · Gui' },
      { name: 'Done (1)', value: '[SD-1](https://sd.atlassian.net/browse/SD-1) Work on SD-1 · Ana' },
      { name: 'By person', value: 'Ana 1/1\nGui 0/1' },
    ]);
    expect(tokens).toEqual([null, 'a+b/c=', 'last']);
  });

  it('continues past an empty page with a new token', async () => {
    fakeJira({
      '': { issues: [issue('SD-1', 'new')], nextPageToken: 'middle' },
      middle: { issues: [], nextPageToken: 'last' },
      last: { issues: [issue('SD-2', 'done')] },
    });

    const reply = await runSprint();
    expect(reply.description).toContain('1/2 done (50%)');
    expect(reply.fields?.[2]?.value).toContain('SD-2');
  });

  it('counts only the first 500 issues and requests no more pages', async () => {
    const batch = (first: number, count: number) =>
      Array.from({ length: count }, (_, i) => issue(`SD-${first + i}`, 'new'));
    const tokens = fakeJira({
      '': { issues: batch(1, 90), nextPageToken: 'b' },
      b: { issues: batch(91, 100), nextPageToken: 'c' },
      c: { issues: batch(191, 100), nextPageToken: 'd' },
      d: { issues: batch(291, 100), nextPageToken: 'e' },
      e: { issues: batch(391, 100), nextPageToken: 'f' },
      f: { issues: batch(491, 30), nextPageToken: 'g' },
      g: { issues: batch(521, 10) },
    });

    const reply = await runSprint();
    expect(reply.description).toContain('0/500 done (0%)');
    expect(reply.fields?.[0]?.name).toBe('To do (500)');
    expect(tokens).toEqual([null, 'b', 'c', 'd', 'e', 'f']);
  });

  it('stops before reusing a token and shows the generic error instead of a partial sprint', async () => {
    const tokens = fakeJira({
      '': { issues: [issue('SD-1', 'new')], nextPageToken: 'a' },
      a: { issues: [issue('SD-2', 'new')], nextPageToken: 'b' },
      b: { issues: [issue('SD-3', 'done')], nextPageToken: 'a' },
    });

    const reply = await runSprint();
    expect(reply.description).toBe("✕ Something broke on my end. It's been logged.");
    expect(tokens).toEqual([null, 'a', 'b']);
  });

  it('gives up with the generic error when Jira keeps sending empty pages', async () => {
    const pages: Record<string, Page> = { '': { issues: [], nextPageToken: 'p1' } };
    for (let i = 1; i < 60; i++) pages[`p${i}`] = { issues: [], nextPageToken: `p${i + 1}` };
    pages.p60 = { issues: [] };
    const tokens = fakeJira(pages);

    const reply = await runSprint();
    expect(reply.description).toBe("✕ Something broke on my end. It's been logged.");
    expect(tokens).toHaveLength(50);
  });

  it('reports no active sprint', async () => {
    fakeJira({}, { sprints: Response.json({ values: [] }) });
    expect((await runSprint()).description).toBe('SD has no active sprint right now.');
  });

  it('explains a board without sprints', async () => {
    fakeJira({}, { sprints: new Response(null, { status: 400 }) });
    expect((await runSprint()).description).toBe("✕ SD's board doesn't use sprints.");
  });

  it('explains a project without a visible board', async () => {
    fakeJira({}, { boards: Response.json({ values: [] }) });
    expect((await runSprint()).description).toBe('✕ SD has no Jira board I can see.');
  });

  it('explains a rejected Jira login', async () => {
    fakeJira({}, { boards: new Response(null, { status: 401 }) });
    expect((await runSprint()).description).toBe(
      `✕ Jira didn't accept the login. JIRA_EMAIL must be the email of the account that made JIRA_API_TOKEN, and the token must be a plain one (not "with scopes").`,
    );
  });
});
