import { describe, expect, it } from 'vitest';
import { activeSprint, findAccountId, type SprintSnapshot } from '../../../src/modules/team/lib/jiraApi.js';
import { progressBar, renderSprint } from '../../../src/modules/team/lib/sprint.js';

const SITE = 'https://sd.atlassian.net';

describe('findAccountId', () => {
  const jira = (users: unknown) => ({ get: async () => users });

  it('returns the person with that email', async () => {
    const users = [
      { accountId: 'acc-1', accountType: 'atlassian', emailAddress: 'gui@example.com' },
      { accountId: 'app', accountType: 'app', emailAddress: 'gui@example.com' },
    ];
    expect(await findAccountId(jira(users), 'gui@example.com')).toBe('acc-1');
  });

  it.each([
    ['an accent that is a character of its own', 'José@example.com'.normalize('NFD'), 'josé@example.com'],
    // Only its lower case exists as one character.
    ['a capital that only has the accent apart', 'J\u030C@example.com', 'j\u030C@example.com'],
  ])('takes %s for the same letter', async (_, shown, typed) => {
    expect(await findAccountId(jira([{ accountId: 'acc-1', emailAddress: shown }]), typed)).toBe('acc-1');
  });

  it('returns null when nobody or several people have that email', async () => {
    expect(await findAccountId(jira([]), 'x@y.z')).toBeNull();
    const twins = ['a', 'b'].map((accountId) => ({ accountId, emailAddress: 'x@y.z' }));
    expect(await findAccountId(jira(twins), 'x@y.z')).toBeNull();
  });
});

describe('activeSprint', () => {
  it('reads the goal and end date', async () => {
    const sprint = { id: 31, name: 'Sprint 4', goal: ' Ship login ', endDate: '2026-10-02T21:00:00.000Z' };
    const get = async (path: string) => (path.includes('/issue') ? { issues: [{ key: 'SD-1', fields: {} }] } : { values: path.includes('/sprint') ? [sprint] : [{ id: 9 }] });
    expect(await activeSprint({ get }, 'SD')).toMatchObject({ name: 'Sprint 4', goal: 'Ship login', endDate: new Date('2026-10-02T21:00:00Z') });
  });
});

describe('renderSprint', () => {
  const base = { status: 'x', assigneeName: null as string | null };
  const sprint: SprintSnapshot = {
    name: 'Sprint 4',
    goal: 'Ship login',
    endDate: new Date('2026-10-02T21:00:00Z'),
    issues: [
      { ...base, key: 'SD-1', summary: 'Login form', category: 'done', assigneeId: 'acc-1', assigneeName: 'Gui' },
      { ...base, key: 'SD-2', summary: 'Auth API', category: 'indeterminate', assigneeId: 'acc-1', assigneeName: 'Gui' },
      { ...base, key: 'SD-3', summary: 'Docs', category: 'new', assigneeId: 'acc-9', assigneeName: 'Ana' },
      { ...base, key: 'SD-4', summary: 'Tests', category: 'new', assigneeId: null },
    ],
  };

  it('shows progress, sections, and who owns what', () => {
    const json = renderSprint(sprint, 'SD', SITE, new Map([['acc-1', 'u1']])).toJSON();
    expect(json.title).toBe('Sprint 4 · SD');
    expect(json.description).toContain('1/4 done (25%)');
    expect(json.description).toContain('**Goal** Ship login');
    const fields = Object.fromEntries(json.fields!.map((f) => [f.name, f.value]));
    expect(fields['To do (2)']).toContain('[SD-3](https://sd.atlassian.net/browse/SD-3) Docs · Ana');
    expect(fields['To do (2)']).toContain('Tests · unassigned');
    expect(fields['In progress (1)']).toContain('Auth API · <@u1>');
    expect(fields['Done (1)']).toContain('SD-1');
    expect(fields['By person']).toBe('<@u1> 1/2\nAna 0/1');
  });

  it('keeps big sections under the field limit', () => {
    const many: SprintSnapshot = {
      ...sprint,
      issues: Array.from({ length: 40 }, (_, i) => ({
        ...base,
        key: `SD-${i}`,
        summary: 'x'.repeat(200),
        category: 'new' as const,
        assigneeId: null,
      })),
    };
    const fields = renderSprint(many, 'SD', SITE, new Map()).toJSON().fields!;
    expect(fields[0]!.value.length).toBeLessThanOrEqual(1024);
    expect(fields[0]!.value).toContain('…and 32 more');
  });

  it('draws a progress bar', () => {
    expect(progressBar(0, 0, 4)).toBe('▱▱▱▱');
    expect(progressBar(1, 2, 4)).toBe('▰▰▱▱');
    expect(progressBar(2, 2, 4)).toBe('▰▰▰▰');
  });
});
