import { InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { command } from '../../../core/define.js';
import { err, info, ok } from '../../../core/embeds.js';
import { UserError } from '../../../core/errors.js';
import { log } from '../../../core/log.js';
import type { Env } from '../../../env.js';
import { findAccountId } from '../lib/jiraApi.js';
import { connectedJira, notConnected } from '../lib/jiraConnection.js';
import {
  describeMember,
  describeTeam,
  linkMember,
  listMembers,
  normalizeGithubLogin,
  parseJiraIdentity,
  unlinkMember,
  type LinkPatch,
} from '../lib/team.js';

/** The same for a hidden email as for none, so nobody learns that a hidden account is there. */
const NOT_FOUND =
  "I couldn't find a Jira account that shows that email. Jira hides most emails, so this happens with correct ones too.";

/** The Jira account with this email, or why there isn't one. */
async function lookUp(env: Env, guildId: string, email: string): Promise<{ accountId: string } | { problem: string }> {
  try {
    const jira = await connectedJira(env, guildId);
    if (!jira) return { problem: notConnected(env) };
    const accountId = await findAccountId(jira, email);
    return accountId ? { accountId } : { problem: NOT_FOUND };
  } catch (error) {
    if (error instanceof UserError) return { problem: error.message };
    log.warn('team: Jira user lookup failed', error);
    return { problem: "I couldn't look that email up in Jira." };
  }
}

export default command({
  data: new SlashCommandBuilder()
    .setName('team')
    .setDescription('Who is on the team and their GitHub/Jira accounts.')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) =>
      s
        .setName('link')
        .setDescription('Link your GitHub and Jira so your work counts toward stats.')
        .addStringOption((o) => o.setName('github').setDescription('GitHub username'))
        .addStringOption((o) =>
          o.setName('jira').setDescription('Your Jira profile link (an email only works if Jira shows it)'),
        )
        .addUserOption((o) => o.setName('member').setDescription('Link someone else (managers only)')),
    )
    .addSubcommand((s) =>
      s
        .setName('unlink')
        .setDescription('Take someone off the team.')
        .addUserOption((o) => o.setName('member').setDescription('Who (default you)')),
    )
    .addSubcommand((s) => s.setName('list').setDescription('Show the team.')),
  guildOnly: true,

  async run({ interaction, env }) {
    if (!interaction.inGuild()) return;
    const guildId = interaction.guildId;
    const sub = interaction.options.getSubcommand();

    if (sub === 'list') {
      const members = await listMembers(guildId);
      await interaction.reply({
        embeds: [info(describeTeam(members), `Team (${members.length})`)],
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const target = interaction.options.getUser('member') ?? interaction.user;
    if (target.id !== interaction.user.id && !interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)) {
      throw new UserError('You need Manage Server to change someone else.');
    }

    if (sub === 'unlink') {
      await unlinkMember(guildId, target.id);
      await interaction.reply({ embeds: [ok(`${target} is off the team.`)], flags: MessageFlags.Ephemeral });
      return;
    }

    const github = interaction.options.getString('github');
    const jira = interaction.options.getString('jira');
    if (!github && !jira) throw new UserError('Give me a GitHub username, a Jira profile link, or both.');

    const patch: LinkPatch = {};
    if (github) patch.githubLogin = normalizeGithubLogin(github);
    let problem: string | null = null;
    if (jira) {
      const identity = parseJiraIdentity(jira);
      if ('jiraAccountId' in identity) {
        patch.jiraAccountId = identity.jiraAccountId;
        patch.jiraEmail = null;
      } else {
        // The lookup can outlast Discord's 3 second reply window.
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const found = await lookUp(env, guildId, identity.jiraEmail);
        if ('accountId' in found) {
          patch.jiraAccountId = found.accountId;
          patch.jiraEmail = identity.jiraEmail;
        } else {
          patch.unmatchedEmail = identity.jiraEmail;
          problem = found.problem;
        }
      }
    }

    const member = await linkMember(guildId, target.id, patch);
    const kept = problem !== null && member.jiraAccountId !== null;
    const unchanged = kept && !github;
    const lines = [`${unchanged ? 'Nothing changed.' : 'Linked.'} ${describeMember(member)}`];
    if (problem) {
      const whose = target.id === interaction.user.id ? 'your' : 'their';
      const next = kept
        ? `I kept the Jira account that was already linked. To change it, paste ${whose} Jira profile link in \`jira\`.`
        : `To count ${whose} Jira work now, paste ${whose} Jira profile link in \`jira\` instead.`;
      lines.push(`${problem} ${next}`);
    }
    const embed = (unchanged ? err : ok)(lines.join('\n'));
    if (interaction.deferred) {
      await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    } else {
      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
  },
});
