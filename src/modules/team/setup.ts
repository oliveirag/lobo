import { ChannelType } from 'discord.js';
import { setupSection } from '../../core/define.js';
import { POST_PERMISSIONS } from '../../core/post.js';
import type { Env } from '../../env.js';
import { refreshBoard } from './lib/deadlines.js';
import { findJira, jiraSetup, notConnected } from './lib/jiraConnection.js';
import { siteLabel } from './lib/jiraPanel.js';
import { getSettings, updateSettings } from './lib/settings.js';

async function sprintLine(env: Env, guildId: string, userId: string): Promise<string> {
  const jira = await findJira(guildId);
  if (jira) return `signed in to ${siteLabel({ name: jira.siteName, url: jira.siteUrl })}. Check or change it with \`/config team jira\`.`;
  if (!jiraSetup(env)) return notConnected(env);
  // Atlassian only lets the owner of lobo's app sign in until sharing is turned on there.
  if (!env.ownerIds.includes(userId)) return "needs a Jira sign-in, which isn't open to other servers yet. Jira posts work without it.";
  return 'not signed in. Do it with `/config team jira`. It is separate from Jira posts.';
}

export default setupSection({
  about: 'Standups, meetings, deadlines, sprints and progress for a group working on a project.',
  channel: {
    what: 'Deadline reminders and the board',
    types: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
    permissions: async () => POST_PERMISSIONS,
    async current(guildId) {
      const id = (await getSettings(guildId)).deadlineChannelId;
      return id ? [id] : [];
    },
    async choose(client, guildId, channelId) {
      const { deadlineChannelId } = await getSettings(guildId);
      if (deadlineChannelId !== channelId) await updateSettings(guildId, { deadlineChannelId: channelId, boardMessageId: null });
      await refreshBoard(client, guildId);
    },
  },
  async more({ guildId, userId, env }) {
    const { standupChannelId, digestChannelId } = await getSettings(guildId);
    return [
      '',
      `**Standups**: ${standupChannelId ? `<#${standupChannelId}>` : 'off. Start them with `/standup config`'}.`,
      `**Weekly digest**: ${digestChannelId ? `<#${digestChannelId}>` : 'off. Start it with `/config team digest`'}.`,
      `**Jira sprint** (\`/sprint\`): ${await sprintLine(env, guildId, userId)}`,
    ];
  },
});
