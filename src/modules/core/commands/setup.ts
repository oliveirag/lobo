import { InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder, type MessageComponentInteraction } from 'discord.js';
import { command } from '../../../core/define.js';
import { UserError } from '../../../core/errors.js';
import {
  CHANNEL_PREFIX,
  FEATURES_ID,
  OPEN_PREFIX,
  chooseChannel,
  chooseFeatures,
  featureScreen,
  mainScreen,
  type Screen,
  type Visit,
} from '../lib/setup.js';

const cantSee = (): UserError => new UserError("I can't see this server right now. Try again in a minute.");

async function answerClick(interaction: MessageComponentInteraction, visit: Visit): Promise<Screen> {
  const id = interaction.customId;
  if (interaction.isStringSelectMenu() && id === FEATURES_ID) {
    const shown = interaction.component.options.filter((o) => o.default).map((o) => o.value);
    await chooseFeatures(visit, new Set(shown), new Set(interaction.values));
  }
  if (interaction.isButton() && id.startsWith(OPEN_PREFIX)) return featureScreen(visit, id.slice(OPEN_PREFIX.length));
  if (interaction.isChannelSelectMenu() && id.startsWith(CHANNEL_PREFIX)) {
    return chooseChannel(visit, id.slice(CHANNEL_PREFIX.length).split(':', 1)[0]!, interaction.values[0]!);
  }
  return mainScreen(visit);
}

export default command({
  data: new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Choose what lobo does in this server and where he posts.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild),
  guildOnly: true,
  memberPermissions: PermissionFlagsBits.ManageGuild,

  async run({ interaction, registry, env }) {
    if (!interaction.inCachedGuild()) throw cantSee();
    const screen = await mainScreen({ registry, env, guild: interaction.guild, userId: interaction.user.id });
    await interaction.reply({ ...screen, flags: MessageFlags.Ephemeral });
  },

  async click({ interaction, registry, env }) {
    if (!interaction.inCachedGuild()) throw cantSee();
    const visit = { registry, env, guild: interaction.guild, userId: interaction.user.id };
    await interaction.deferUpdate();
    await interaction.editReply(await answerClick(interaction, visit));
  },
});
