import { UserError } from '../../../core/errors.js';
import { prisma } from '../../../db.js';
import { activeSprint, type SprintSnapshot } from './jiraApi.js';
import type { JiraSite } from './jiraConnection.js';
import { feedKeys } from './stats.js';

/** The site a project's latest update came from, like "https://acme.atlassian.net". Null before the first one. */
async function updatesFrom(guildId: string, key: string): Promise<string | null> {
  const feed = await prisma.devFeed.findUnique({ where: { guildId_source_key: { guildId, source: 'jira', key } } });
  const latest = await prisma.feedEvent.findFirst({
    // Updates stay saved after a server stops following a project, which can move to another site before they add it again.
    where: { guildId, source: 'jira', key, url: { not: null }, createdAt: { gte: feed?.createdAt } },
    orderBy: { id: 'desc' },
    select: { url: true },
  });
  return latest?.url && URL.canParse(latest.url) ? new URL(latest.url).origin : null;
}

/** The active sprint of a project the server follows. Null when there is none. Refuses any other project. */
export async function followedSprint(jira: JiraSite, guildId: string, key: string): Promise<SprintSnapshot | null> {
  // Whoever connected Jira may see far more than the members here should.
  const { jira: followed } = await feedKeys(guildId);
  if (!followed.includes(key)) {
    throw new UserError(`This server doesn't follow ${key}, only ${followed.join(', ')}. Someone with Manage Server can add it with \`/config dev add\`.`);
  }
  // Two sites can both have a project APP. The one the server follows is the one that sends it updates.
  const source = await updatesFrom(guildId, key);
  if (source && source !== jira.url) {
    throw new UserError(
      `The ${key} updates here come from ${source}, but this server's Jira is connected to ${jira.url}. Someone with Manage Server can change the site with \`/config team jira\`.`,
    );
  }
  return activeSprint(jira, key);
}
