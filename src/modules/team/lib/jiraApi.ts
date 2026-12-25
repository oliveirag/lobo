import { z } from 'zod';
import { UserError } from '../../../core/errors.js';
import { JiraApiError, type JiraSite } from './jiraConnection.js';

/** Reads a path of Jira's REST API. */
export type JiraReader = Pick<JiraSite, 'get'>;

export type StatusCategory = 'new' | 'indeterminate' | 'done';

export interface SprintIssue {
  key: string;
  summary: string;
  status: string;
  category: StatusCategory;
  assigneeId: string | null;
  assigneeName: string | null;
}

export interface SprintSnapshot {
  name: string;
  goal: string | null;
  endDate: Date | null;
  issues: SprintIssue[];
}

const MAX_ISSUES = 500;
const MAX_PAGES = 50;

const userList = z.array(
  z.object({ accountId: z.string(), displayName: z.string().optional(), accountType: z.string().optional() }),
);

/** Jira hides most emails, but user search still matches on them. Null when nobody (or several people) match. */
export async function findAccountId(jira: JiraReader, email: string): Promise<string | null> {
  const users = userList.parse(await jira.get(`/rest/api/3/user/search?query=${encodeURIComponent(email)}`));
  const people = users.filter((u) => !u.accountType || u.accountType === 'atlassian');
  return people.length === 1 ? people[0]!.accountId : null;
}

const boards = z.object({ values: z.array(z.object({ id: z.number(), type: z.string().optional() })) });
const sprints = z.object({
  values: z.array(
    z.object({ id: z.number(), name: z.string(), goal: z.string().nullish(), endDate: z.string().nullish() }),
  ),
});
const issuePage = z.object({
  nextPageToken: z.string().nullish(),
  issues: z.array(
    z.object({
      key: z.string(),
      fields: z.object({
        summary: z.string().nullish(),
        status: z.object({ name: z.string(), statusCategory: z.object({ key: z.string() }).nullish() }).nullish(),
        assignee: z.object({ accountId: z.string(), displayName: z.string().nullish() }).nullish(),
      }),
    }),
  ),
});

const category = (key: string | undefined): StatusCategory =>
  key === 'done' ? 'done' : key === 'indeterminate' ? 'indeterminate' : 'new';

async function boardsOf(jira: JiraReader, projectKey: string): Promise<z.infer<typeof boards>['values']> {
  try {
    return boards.parse(await jira.get(`/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(projectKey)}`)).values;
  } catch (error) {
    if (error instanceof JiraApiError && [400, 404].includes(error.status)) {
      throw new UserError(`I can't find ${projectKey} in this server's Jira. It may be on another site, or hidden from whoever connected it.`);
    }
    throw error;
  }
}

/** The project's active sprint and its issues. Null when the board has no active sprint. */
export async function activeSprint(jira: JiraReader, projectKey: string): Promise<SprintSnapshot | null> {
  const found = await boardsOf(jira, projectKey);
  const board = found.find((b) => b.type === 'scrum') ?? found[0];
  if (!board) throw new UserError(`${projectKey} has no Jira board I can see.`);

  let active;
  try {
    active = sprints.parse(await jira.get(`/rest/agile/1.0/board/${board.id}/sprint?state=active`));
  } catch (error) {
    // Kanban boards answer 400 here: they don't have sprints.
    if (error instanceof JiraApiError && error.status === 400) {
      throw new UserError(`${projectKey}'s board doesn't use sprints.`);
    }
    throw error;
  }
  const sprint = active.values[0];
  if (!sprint) return null;

  const issues: SprintIssue[] = [];
  // Several projects can share a board, and only this one was asked for.
  const only = encodeURIComponent(`project = "${projectKey}"`);
  const firstPage = `/rest/software/1.0/sprint/${sprint.id}/issue?fields=summary,status,assignee&maxResults=100&jql=${only}`;
  const seenTokens = new Set<string>();
  let path = firstPage;
  while (true) {
    const page = issuePage.parse(await jira.get(path));
    const own = page.issues.filter((i) => i.key.startsWith(`${projectKey}-`));
    for (const issue of own.slice(0, MAX_ISSUES - issues.length)) {
      const f = issue.fields;
      issues.push({
        key: issue.key,
        summary: f.summary ?? '',
        status: f.status?.name ?? '?',
        category: category(f.status?.statusCategory?.key),
        assigneeId: f.assignee?.accountId ?? null,
        assigneeName: f.assignee?.displayName ?? null,
      });
    }
    const token = page.nextPageToken;
    if (issues.length >= MAX_ISSUES || !token) break;
    if (seenTokens.has(token)) throw new Error('Jira repeated a sprint page token');
    seenTokens.add(token);
    if (seenTokens.size >= MAX_PAGES) throw new Error(`Jira sent more than ${MAX_PAGES} sprint pages`);
    path = `${firstPage}&nextPageToken=${encodeURIComponent(token)}`;
  }

  return {
    name: sprint.name,
    goal: sprint.goal?.trim() || null,
    endDate: sprint.endDate ? new Date(sprint.endDate) : null,
    issues,
  };
}
