import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { command } from '../../../core/define.js';
import { info } from '../../../core/embeds.js';
import { UserError } from '../../../core/errors.js';
import { normalizeTarget } from '../../dev/lib/feeds.js';
import { followedSprint } from '../lib/followedSprint.js';
import { connectedJira, notConnected } from '../lib/jiraConnection.js';
import { renderSprint } from '../lib/sprint.js';
import { feedKeys } from '../lib/stats.js';
import { byJiraAccount, listMembers } from '../lib/team.js';

export default command({
  data: new SlashCommandBuilder()
    .setName('sprint')
    .setDescription("Show the active Jira sprint: what's to do, in progress, and done.")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((o) => o.setName('project').setDescription('A Jira project this server follows, like APP')),
  guildOnly: true,
  cooldownSeconds: 10,

  async run({ interaction, env }) {
    if (!interaction.inGuild()) return;
    const guildId = interaction.guildId;

    const { jira: followed } = await feedKeys(guildId);
    if (followed.length === 0) {
      throw new UserError("This server doesn't follow a Jira project. Someone with Manage Server can add one with `/config dev add`.");
    }
    const asked = interaction.options.getString('project');
    if (!asked && followed.length > 1) throw new UserError(`This server follows ${followed.join(', ')}. Pick one with \`project\`.`);
    const project = asked ? normalizeTarget('jira', asked) : followed[0]!;
    // Whoever connected Jira may see far more than the members here should.
    if (!followed.includes(project)) {
      throw new UserError(
        `This server doesn't follow ${project}, only ${followed.join(', ')}. Someone with Manage Server can add it with \`/config dev add\`.`,
      );
    }

    const jira = await connectedJira(env, guildId);
    if (!jira) throw new UserError(notConnected(env));

    await interaction.deferReply();
    const sprint = await followedSprint(jira, guildId, project);
    if (!sprint) {
      await interaction.editReply({ embeds: [info(`${project} has no active sprint right now.`)] });
      return;
    }
    const assignees = byJiraAccount(await listMembers(guildId));
    await interaction.editReply({
      embeds: [renderSprint(sprint, project, jira.url, assignees)],
      allowedMentions: { parse: [] },
    });
  },
});
