import { z } from 'zod';
import { MAX_PART, plain } from './text.js';
import type { DevEventKind, NormalizedEvent } from './types.js';

const user = z.object({ login: z.string() });
const repository = z.object({ full_name: z.string() });

const pullRequest = z.object({
  number: z.number(),
  title: z.string(),
  html_url: z.string(),
  user,
  merged: z.boolean().nullish(),
  merged_by: user.nullish(),
  base: z.object({ ref: z.string() }),
  draft: z.boolean().optional(),
});

const pullRequestEvent = z.object({
  action: z.string(),
  repository,
  sender: user.optional(),
  requested_reviewer: user.nullish(),
  requested_team: z.object({ name: z.string() }).nullish(),
  pull_request: pullRequest,
});

const reviewEvent = z.object({
  action: z.string(),
  repository,
  pull_request: pullRequest,
  review: z.object({
    state: z.string(),
    body: z.string().nullish(),
    user,
    html_url: z.string(),
  }),
});

const workflowRunEvent = z.object({
  action: z.string(),
  repository: repository.extend({ html_url: z.string().optional() }),
  workflow_run: z.object({
    name: z.string().nullish(),
    head_branch: z.string().nullish(),
    head_sha: z.string().nullish(),
    head_commit: z.object({ message: z.string() }).nullish(),
    conclusion: z.string().nullish(),
    html_url: z.string(),
    run_number: z.number(),
    actor: user.nullish(),
  }),
});

const releaseEvent = z.object({
  action: z.string(),
  repository,
  release: z.object({
    tag_name: z.string(),
    name: z.string().nullish(),
    html_url: z.string(),
    prerelease: z.boolean(),
    author: user.nullish(),
  }),
});

const pushEvent = z.object({
  ref: z.string(),
  deleted: z.boolean().optional(),
  compare: z.string().nullish(),
  repository: repository.extend({ default_branch: z.string().optional() }),
  sender: user,
  commits: z
    .array(
      z.object({
        id: z.string().optional(),
        message: z.string().optional(),
        url: z.string().optional(),
        distinct: z.boolean().optional(),
      }),
    )
    .default([]),
});

// Together these always fit in a post's details, so nothing gets cut in the middle of a link.
const PUSH_COMMITS_SHOWN = 5;
const MAX_SUBJECT = 300;
const MAX_QUOTE = 3_000;
/** The most commits GitHub puts in one push. */
const MAX_PUSH_COMMITS = 2_048;

type PushCommit = z.infer<typeof pushEvent>['commits'][number];

const COMMIT_ID = /^[0-9a-f]{7,64}$/i;
/** An address that can't end the link it's put in. */
const LINKABLE = /^https?:\/\/[\w.:/-]{1,300}$/;

const name = (text: string): string => plain(text, MAX_PART);
const firstLine = (text: string | null | undefined, max: number): string => plain(text?.split('\n')[0] ?? '', max);

/** A commit's short number, linked when it has a good address, then its message. Leaves out what's missing. */
function commitText(id: string | null | undefined, url: string | null | undefined, message: string | undefined): string {
  const short = id && COMMIT_ID.test(id) ? `\`${id.slice(0, 7)}\`` : '';
  const sha = short && url && LINKABLE.test(url) ? `[${short}](${url})` : short;
  return [sha, firstLine(message, MAX_SUBJECT)].filter(Boolean).join(' ');
}

/** One linked line per commit (newest last, capped), then who pushed. */
function pushDetail(commits: PushCommit[], pusher: string): string {
  const lines = commits.slice(0, PUSH_COMMITS_SHOWN).map((c) => commitText(c.id, c.url, c.message));
  const hidden = commits.length - PUSH_COMMITS_SHOWN;
  if (hidden > 0) lines.push(`…and ${hidden} more`);
  lines.push(`**By** ${name(pusher)} · pull to update`);
  return lines.join('\n');
}

const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

/** Branch, linked short commit, and who ran it, one per line. Null when the payload has none of them. */
function failureDetail(
  repoUrl: string | undefined,
  branch: string | null | undefined,
  sha: string | null | undefined,
  message: string | undefined,
  actor: string | null,
): string | null {
  const lines: string[] = [];
  if (branch) lines.push(`**Branch** ${name(branch)}`);
  const commit = sha ? commitText(sha, repoUrl && `${repoUrl}/commit/${sha}`, message) : '';
  if (commit) lines.push(`**Commit** ${commit}`);
  if (actor) lines.push(`**By** ${name(actor)}`);
  return lines.length > 0 ? lines.join('\n') : null;
}

function event(
  kind: DevEventKind,
  fullName: string,
  actor: string | null,
  fields: Pick<NormalizedEvent, 'title' | 'url' | 'detail'> & { count?: number; stream?: string },
): NormalizedEvent {
  return {
    source: 'github',
    kind,
    key: fullName.toLowerCase(),
    actor,
    actorName: actor,
    title: fields.title,
    url: fields.url,
    detail: fields.detail,
    count: fields.count ?? null,
    stream: fields.stream ?? null,
  };
}

export function normalizeGithub(eventName: string, payload: unknown): NormalizedEvent[] {
  switch (eventName) {
    case 'pull_request': {
      const parsed = pullRequestEvent.safeParse(payload);
      if (!parsed.success) return [];
      const { action, repository: repo, pull_request: pr } = parsed.data;
      const base = { title: `#${pr.number} ${pr.title}`, url: pr.html_url };
      if ((action === 'opened' && !pr.draft) || action === 'ready_for_review') {
        return [event('pr.opened', repo.full_name, pr.user.login, { ...base, detail: `${name(pr.user.login)} wants to merge into ${name(pr.base.ref)}` })];
      }
      if (action === 'closed' && pr.merged) {
        const by = pr.merged_by ? ` by ${name(pr.merged_by.login)}` : '';
        return [event('pr.merged', repo.full_name, pr.user.login, { ...base, detail: `Merged into ${name(pr.base.ref)}${by}` })];
      }
      if (action === 'review_requested') {
        const { requested_reviewer: person, requested_team: team } = parsed.data;
        if (!person && !team) return [];
        const reviewer = person ? name(person.login) : `team ${name(team!.name)}`;
        const asker = parsed.data.sender?.login ?? pr.user.login;
        return [event('pr.review_requested', repo.full_name, asker, { ...base, detail: `${name(asker)} asked ${reviewer} for a review` })];
      }
      return [];
    }
    case 'pull_request_review': {
      const parsed = reviewEvent.safeParse(payload);
      if (!parsed.success || parsed.data.action !== 'submitted') return [];
      const { repository: repo, pull_request: pr, review } = parsed.data;
      const reviewer = review.user.login;
      const quote = firstLine(review.body, MAX_QUOTE);
      const withQuote = (line: string) => (quote ? `${line}\n> ${quote}` : line);
      const base = { title: `#${pr.number} ${pr.title}`, url: review.html_url };
      if (review.state === 'approved') {
        return [event('pr.approved', repo.full_name, reviewer, { ...base, detail: withQuote(`Approved by ${name(reviewer)}`) })];
      }
      if (review.state === 'changes_requested') {
        return [event('pr.changes_requested', repo.full_name, reviewer, { ...base, detail: withQuote(`${name(reviewer)} requested changes`) })];
      }
      return [];
    }
    case 'workflow_run': {
      const parsed = workflowRunEvent.safeParse(payload);
      if (!parsed.success) return [];
      const { action, repository: repo, workflow_run: run } = parsed.data;
      if (action !== 'completed') return [];
      const failed = FAILED.has(run.conclusion ?? '');
      if (!failed && run.conclusion !== 'success') return [];
      const workflow = run.name ?? 'Workflow';
      const actor = run.actor?.login ?? null;
      return [
        event(failed ? 'workflow.failed' : 'workflow.succeeded', repo.full_name, actor, {
          title: `${workflow} #${run.run_number} ${failed ? 'failed' : 'passed'}`,
          url: run.html_url,
          detail: failureDetail(repo.html_url, run.head_branch, run.head_sha, run.head_commit?.message, actor),
          stream: `${workflow}@${run.head_branch ?? ''}`,
        }),
      ];
    }
    case 'release': {
      const parsed = releaseEvent.safeParse(payload);
      if (!parsed.success || parsed.data.action !== 'published') return [];
      const { repository: repo, release } = parsed.data;
      return [
        event('release.published', repo.full_name, release.author?.login ?? null, {
          title: release.name?.trim() || release.tag_name,
          url: release.html_url,
          detail: `${release.prerelease ? 'Pre-release' : 'Tagged'} ${name(release.tag_name)}`,
        }),
      ];
    }
    case 'push': {
      // Checked first, because reading each one is slow.
      const sent = (payload as { commits?: unknown } | null)?.commits;
      if (Array.isArray(sent) && sent.length > MAX_PUSH_COMMITS) return [];
      const parsed = pushEvent.safeParse(payload);
      if (!parsed.success) return [];
      const { ref, deleted, compare, repository: repo, sender, commits } = parsed.data;
      if (deleted || !ref.startsWith('refs/heads/')) return [];
      const distinct = commits.filter((c) => c.distinct !== false);
      const count = distinct.length;
      if (count === 0) return [];
      const branch = ref.slice('refs/heads/'.length);
      const onDefault = branch === repo.default_branch;
      return [
        event(onDefault ? 'push.default' : 'push', repo.full_name, sender.login, {
          title: `${count} commit${count === 1 ? '' : 's'} to ${branch}`,
          url: compare ?? null,
          detail: onDefault ? pushDetail(distinct, sender.login) : null,
          count,
        }),
      ];
    }
    default:
      return [];
  }
}
