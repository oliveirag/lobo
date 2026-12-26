import {
  Events,
  MessageFlags,
  PermissionFlagsBits,
  type Interaction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { event } from '../../../core/define.js';
import { ok } from '../../../core/embeds.js';
import { UserError, reportError } from '../../../core/errors.js';
import { log } from '../../../core/log.js';
import type { Repliable } from '../../../core/reply.js';
import { processEnv } from '../../../env.js';
import { forgetJira, saveJira } from '../lib/jiraConnection.js';
import { CODE_ID, DISCONNECT_ID, JIRA_PREFIX, SITE_ID, codeModal, siteLabel, siteMenu } from '../lib/jiraPanel.js';
import { enterCode, pickSite } from '../lib/jiraSignIn.js';

async function connect(interaction: ModalSubmitInteraction<'cached'> | StringSelectMenuInteraction<'cached'>, cloudId: string) {
  const { site, login } = pickSite(interaction.guildId, interaction.user.id, cloudId);
  await saveJira(processEnv(), interaction.guildId, site, login);
  return { embeds: [ok(`Connected to ${siteLabel(site)}. Try \`/sprint\`.`)] };
}

async function submitCode(interaction: ModalSubmitInteraction<'cached'>): Promise<void> {
  const sites = enterCode(interaction.guildId, interaction.user.id, interaction.fields.getTextInputValue('code'));
  const answer = sites.length === 1 ? await connect(interaction, sites[0]!.cloudId) : siteMenu(sites);
  await interaction.reply({ ...answer, flags: MessageFlags.Ephemeral });
}

export default event({
  name: Events.InteractionCreate,
  async run(interaction: Interaction) {
    if (!interaction.inCachedGuild()) return;
    if (!(interaction.isButton() || interaction.isModalSubmit() || interaction.isStringSelectMenu())) return;
    if (!interaction.customId.startsWith(JIRA_PREFIX)) return;
    try {
      // Discord says what they're allowed to do at this moment, which can differ from when they started.
      if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)) {
        throw new UserError('You need Manage Server to connect or disconnect Jira.');
      }
      if (interaction.isButton() && interaction.customId === CODE_ID) await interaction.showModal(codeModal());
      else if (interaction.isModalSubmit() && interaction.customId === CODE_ID) await submitCode(interaction);
      else if (interaction.isStringSelectMenu() && interaction.customId === SITE_ID) {
        await interaction.update({ ...(await connect(interaction, interaction.values[0]!)), components: [] });
      } else if (interaction.isButton() && interaction.customId === DISCONNECT_ID) {
        await forgetJira(interaction.guildId);
        await interaction.update({ embeds: [ok("Disconnected. This server's Jira login is deleted.")], components: [] });
      }
    } catch (error) {
      await reportError(interaction as unknown as Repliable, error, log);
    }
  },
});
