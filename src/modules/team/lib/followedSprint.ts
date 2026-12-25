import { UserError } from '../../../core/errors.js';
import { prisma } from '../../../db.js';
import { activeSprint, type SprintSnapshot } from './jiraApi.js';
import type { JiraSite } from './jiraConnection.js';

/** The site a project's latest update came from, like "https://acme.atlassian.net". Null before the first one. */
async function updatesFrom(guildId: string, key: string): Promise<string | null> {
  const latest = await prisma.feedEvent.findFirst({
    where: { guildId, source: 'jira', key, url: { not: null } },
    orderBy: { id: 'desc' },
    select: { url: true },
  });
  return latest?.url && URL.canParse(latest.url) ? new URL(latest.url).origin : null;
}

/** The active sprint of a project the server follows. Null when there is none. */
export async function followedSprint(jira: JiraSite, guildId: string, key: string): Promise<SprintSnapshot | null> {
  // Two sites can both have a project APP. The one the server follows is the one that sends it updates.
  const source = await updatesFrom(guildId, key);
  if (source && source !== jira.url) {
    throw new UserError(
      `The ${key} updates here come from ${source}, but this server's Jira is connected to ${jira.url}. Someone with Manage Server can change the site with \`/config team jira\`.`,
    );
  }
  return activeSprint(jira, key);
}
