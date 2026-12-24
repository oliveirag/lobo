import type { FeedSource } from './types.js';

/** What a manager reads next to a webhook, in each source's own words. */
export interface Instructions {
  /** What the source calls the address. */
  urlName: string;
  /** `keys` are the repos or projects the server follows. */
  steps(keys: string[]): string[];
  scope: string;
  added(key: string, channel: string): string;
  /** What to do at the source once a feed is removed. */
  removed?: string;
  /** After a reconnect. */
  replaced: string;
  /** After a reconnect in a server that follows nothing yet. */
  replacedButUnused: string;
  /** What else a reconnect means updating. */
  alsoUpdate: string;
}

export const INSTRUCTIONS: Record<FeedSource, Instructions> = {
  github: {
    urlName: 'Payload URL',
    steps: () => [
      '1. On GitHub, open the repo, then Settings → Webhooks → Add webhook.',
      '2. Paste the payload URL and the secret from below.',
      '3. Set the content type to `application/json`.',
      '4. Pick "Let me select individual events": Pull requests, Pull request reviews, Workflow runs, Releases and Pushes.',
      '5. Add the webhook. GitHub shows a green check when it reaches me.',
    ],
    scope: 'Every repo this server follows uses this same webhook.',
    added: (key, channel) => `GitHub **${key}** posts in ${channel} once its webhook is on GitHub:`,
    replaced: 'Use this GitHub webhook in every repo this server follows. Any earlier one from me stopped working, so replace it:',
    replacedButUnused:
      "This is the server's new GitHub webhook. It doesn't follow any repos yet, so run `/config dev add` for each one too:",
    alsoUpdate: 'so the repos you already connected would need the new ones',
  },
  jira: {
    urlName: 'URL',
    steps: (keys) => [
      "1. In Jira, open Settings → System → WebHooks. Only a Jira admin can, so ask one if that isn't you. Create a webhook named after this server, or edit this server's if it already has one.",
      '2. Paste the URL and the secret from below.',
      `3. Set the JQL filter to ${jiraFilter(keys)}, so Jira doesn't send me your other projects.`,
      '4. Under Issue, pick only created and updated.',
      "5. Save it, then create or move an issue. Jira doesn't send a test, so that's how you see that it reaches me.",
    ],
    scope: 'One webhook in Jira covers every project this server follows.',
    added: (key, channel) => `Jira **${key}** posts in ${channel} once this server's webhook in Jira has the filter from step 3:`,
    removed: "Also take it out of the webhook's JQL filter, or turn the webhook off if it was the only project, so Jira stops sending it to me.",
    replaced: "This is the server's new Jira webhook. If it already had one, that one stopped working, so replace its URL and secret. Leave other servers' webhooks alone:",
    replacedButUnused:
      "This is the server's new Jira webhook. It doesn't follow any projects yet, so run `/config dev add` for each one too:",
    alsoUpdate: 'so the webhook in Jira would need the new ones',
  },
};

function jiraFilter(keys: string[]): string {
  if (keys.length === 0) return 'your projects, for example `project in ("APP")`';
  // Quoted, because a project key can also be a JQL keyword.
  return `\`project in (${keys.map((key) => `"${key}"`).join(', ')})\``;
}
