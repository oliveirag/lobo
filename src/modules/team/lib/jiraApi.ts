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
const MAX_BOARDS = 5;
const MAX_SPRINTS = 10;

const userList = z.array(
  z.object({ accountId: z.string(), emailAddress: z.string().nullish(), accountType: z.string().optional() }),
);

const plainEmail = (email: string): string => email.toLowerCase().normalize('NFC');

/**
 * The person whose email is exactly this one. Jira's search also finds longer emails and names that start with it, and
 * hides most emails, so it's null unless Jira shows the email on one account.
 */
export async function findAccountId(jira: JiraReader, email: string): Promise<string | null> {
  const users = userList.parse(await jira.get(`/rest/api/3/user/search?query=${encodeURIComponent(email)}`));
  const people = users.filter((u) => !u.accountType || u.accountType === 'atlassian');
  const matches = people.filter((u) => u.emailAddress && plainEmail(u.emailAddress) === plainEmail(email));
  return matches.length === 1 ? matches[0]!.accountId : null;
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

/** One project's issues in a sprint. */
async function issuesIn(jira: JiraReader, sprintId: number, projectKey: string): Promise<SprintIssue[]> {
  const issues: SprintIssue[] = [];
  const only = encodeURIComponent(`project = "${projectKey}"`);
  const firstPage = `/rest/software/1.0/sprint/${sprintId}/issue?fields=summary,status,assignee&maxResults=100&jql=${only}`;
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
    if (issues.length >= MAX_ISSUES || !token) return issues;
    if (seenTokens.has(token)) throw new Error('Jira repeated a sprint page token');
    seenTokens.add(token);
    if (seenTokens.size >= MAX_PAGES) throw new Error(`Jira sent more than ${MAX_PAGES} sprint pages`);
    path = `${firstPage}&nextPageToken=${encodeURIComponent(token)}`;
  }
}

/** Null for a board that doesn't use sprints. */
async function activeSprintsOf(jira: JiraReader, boardId: number): Promise<z.infer<typeof sprints>['values'] | null> {
  try {
    return sprints.parse(await jira.get(`/rest/agile/1.0/board/${boardId}/sprint?state=active`)).values;
  } catch (error) {
    // Kanban boards answer 400 here.
    if (error instanceof JiraApiError && error.status === 400) return null;
    throw error;
  }
}

/** The project's active sprint and its issues. Null when its boards have no active sprint with any. */
export async function activeSprint(jira: JiraReader, projectKey: string): Promise<SprintSnapshot | null> {
  const found = await boardsOf(jira, projectKey);
  if (found.length === 0) throw new UserError(`${projectKey} has no Jira board I can see.`);
  // Boards of team-managed projects have the type "simple", with sprints or without.
  const scrumFirst = found.filter((b) => b.type !== 'kanban').sort((a, b) => Number(b.type === 'scrum') - Number(a.type === 'scrum'));
  const boardsToCheck = scrumFirst.length > 0 ? scrumFirst.slice(0, MAX_BOARDS) : found.slice(0, 1);

  // Several projects can share a board. A sprint without this one's issues belongs to the others, name and goal included.
  const checked = new Set<number>();
  let usesSprints = false;
  for (const board of boardsToCheck) {
    const active = await activeSprintsOf(jira, board.id);
    if (!active) continue;
    usesSprints = true;
    for (const sprint of active) {
      if (checked.has(sprint.id)) continue;
      if (checked.size >= MAX_SPRINTS) return null;
      checked.add(sprint.id);
      const issues = await issuesIn(jira, sprint.id, projectKey);
      if (issues.length === 0) continue;
      return {
        name: sprint.name,
        goal: sprint.goal?.trim() || null,
        endDate: sprint.endDate ? new Date(sprint.endDate) : null,
        issues,
      };
    }
  }
  if (!usesSprints) throw new UserError(`${projectKey}'s board doesn't use sprints.`);
  return null;
}
