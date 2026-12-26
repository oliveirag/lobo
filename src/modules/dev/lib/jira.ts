import { z } from 'zod';
import { MAX_PART, plain } from './text.js';
import type { NormalizedEvent } from './types.js';

const person = z.object({ accountId: z.string(), displayName: z.string() });

/** An update changes each field once, so a real one stays below this. Without a limit, one request could hold up every server. */
const MAX_CHANGES = 10;

/** Every JavaScript object already has a `toString`, so an item sent without one has to say so. */
const change = z.preprocess(
  (item) => ({ toString: null, ...(item as object) }),
  z.object({ field: z.enum(['status', 'assignee']), fromString: z.string().nullish(), toString: z.string().nullish() }),
);

/** The changes lobo posts. The rest are skipped before they are checked, because there can be any number of them. */
function postedChanges(items: unknown[]): z.infer<typeof change>[] {
  return items
    .filter((item) => ['status', 'assignee'].includes((item as { field?: string } | null)?.field ?? ''))
    .slice(0, MAX_CHANGES)
    .flatMap((item) => change.safeParse(item).data ?? []);
}

const issueEvent = z.object({
  webhookEvent: z.string(),
  user: person.nullish(),
  issue: z.object({
    key: z.string(),
    self: z.string(),
    fields: z.object({
      summary: z.string(),
      project: z.object({ key: z.string() }),
      issuetype: z.object({ name: z.string() }).nullish(),
      status: z.object({ name: z.string(), statusCategory: z.object({ key: z.string() }).nullish() }).nullish(),
    }),
  }),
  changelog: z.object({ items: z.custom<unknown[]>(Array.isArray) }).nullish(),
});

const part = (text: string): string => plain(text, MAX_PART);

function browseUrl(self: string, issueKey: string): string | null {
  try {
    return `${new URL(self).origin}/browse/${issueKey}`;
  } catch {
    return null;
  }
}

export function normalizeJira(payload: unknown): NormalizedEvent[] {
  const parsed = issueEvent.safeParse(payload);
  if (!parsed.success) return [];
  const { webhookEvent, user, issue, changelog } = parsed.data;
  const common = {
    source: 'jira' as const,
    key: issue.fields.project.key.toUpperCase(),
    actor: user?.accountId ?? null,
    actorName: user?.displayName ?? null,
    title: `${issue.key} ${issue.fields.summary}`,
    url: browseUrl(issue.self, issue.key),
    count: null,
    stream: null,
  };

  if (webhookEvent === 'jira:issue_created') {
    const type = issue.fields.issuetype?.name ?? 'Issue';
    return [{ ...common, kind: 'issue.created', detail: `${part(type)} created${user ? ` by ${part(user.displayName)}` : ''}` }];
  }
  if (webhookEvent !== 'jira:issue_updated') return [];

  const events: NormalizedEvent[] = [];
  for (const item of postedChanges(changelog?.items ?? [])) {
    if (item.field === 'status') {
      const done = issue.fields.status?.statusCategory?.key === 'done';
      events.push({
        ...common,
        kind: done ? 'issue.done' : 'issue.transitioned',
        detail: `${part(item.fromString ?? '?')} → ${part(item.toString ?? '?')}`,
      });
    } else {
      events.push({ ...common, kind: 'issue.assigned', detail: item.toString ? `Assigned to ${part(item.toString)}` : 'Unassigned' });
    }
  }
  return events;
}
