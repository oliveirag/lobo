import type { JiraConnection } from '@prisma/client';
import { ChannelType, MessageFlags, type ChatInputCommandInteraction, type PermissionsString } from 'discord.js';
import { configSection } from '../../core/define.js';
import { info, ok } from '../../core/embeds.js';
import { UserError } from '../../core/errors.js';
import { log } from '../../core/log.js';
import { EDIT_PERMISSIONS, POST_PERMISSIONS, whyCantPost } from '../../core/post.js';
import { prisma } from '../../db.js';
import type { Env } from '../../env.js';
import { signInUrl } from './lib/atlassian.js';
import { refreshBoard } from './lib/deadlines.js';
import { configureDigest, disableDigest, scheduleNextDigest } from './lib/digest.js';
import { JiraDown, NeedsReconnect, UNAVAILABLE, connectedJira, findJira, jiraSetup } from './lib/jiraConnection.js';
import { renderPanel, siteLabel } from './lib/jiraPanel.js';
import { startSignIn } from './lib/jiraSignIn.js';
import { getSettings, updateSettings } from './lib/settings.js';
import { scheduleNextOpen } from './lib/standups.js';
import { csvDays, formatDays, isValidTimeZone, parseClock, stamp, weekdayLabel } from './lib/time.js';

const TEXT_CHANNELS = [ChannelType.GuildText, ChannelType.GuildAnnouncement] as const;

const DAY_CHOICES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map(
  (name, value) => ({ name, value }),
);

function postableChannel(interaction: ChatInputCommandInteraction<'cached'>, needed: PermissionsString[]) {
  const channel = interaction.options.getChannel('channel', true, [...TEXT_CHANNELS]);
  const problem = whyCantPost(channel, needed);
  if (problem) throw new UserError(problem);
  return channel;
}

/** Asks Jira, because a login can stop working without anyone here doing anything. */
async function jiraStatus(env: Env, guildId: string, connection: JiraConnection | null): Promise<string> {
  if (!connection) return jiraSetup(env) ? "Jira isn't connected." : UNAVAILABLE;
  const site = `Connected to ${siteLabel({ name: connection.siteName, url: connection.siteUrl })}`;
  try {
    await (await connectedJira(env, guildId))?.get('/rest/api/3/myself');
    return `${site}.`;
  } catch (error) {
    if (error instanceof NeedsReconnect) return `${site}, but Jira doesn't accept this login anymore. Sign in again to fix it.`;
    if (error instanceof JiraDown) return `${site}, but I couldn't reach it just now.`;
    if (!jiraSetup(env)) return `${site}, but I can't use it. ${UNAVAILABLE}`;
    // Whatever it is, managers still need the buttons to change the site or disconnect it.
    if (!(error instanceof UserError)) log.warn('team: checking a Jira connection failed', error);
    return `${site}, but Jira won't let me read it. Sign in again or pick another site.`;
  }
}

async function showJira(interaction: ChatInputCommandInteraction<'cached'>, env: Env): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { guild, user } = interaction;
  const connection = await findJira(guild.id);
  const status = await jiraStatus(env, guild.id, connection);
  const setup = jiraSetup(env);
  const link =
    setup &&
    signInUrl(setup.app, setup.callback, startSignIn({ guildId: guild.id, guildName: guild.name, userId: user.id, userName: user.username }).state);
  try {
    await interaction.editReply(renderPanel({ status, connected: connection !== null, link }));
  } catch (error) {
    // Discord's error carries the whole reply, sign-in link included, so only its code can be logged.
    log.warn(`couldn't show a Jira sign-in link to a manager (Discord error ${String((error as { code?: unknown }).code)})`);
    throw new UserError("I couldn't show you the link to connect Jira. Try again.");
  }
}

const next = (at: Date | null): string => (at ? ` Next one ${stamp(at, 'f')}.` : '');

export default configSection({
  build: (g) =>
    g
      .addSubcommand((s) =>
        s
          .setName('digest')
          .setDescription('Post a weekly digest of who did what.')
          .addChannelOption((o) =>
            o
              .setName('channel')
              .setDescription('Where the digest goes')
              .setRequired(true)
              .addChannelTypes(...TEXT_CHANNELS),
          )
          .addIntegerOption((o) =>
            o.setName('day').setDescription('Day to post (default Friday)').addChoices(...DAY_CHOICES),
          )
          .addStringOption((o) => o.setName('time').setDescription('Like 5pm (default 17:00)')),
      )
      .addSubcommand((s) => s.setName('digest-off').setDescription('Stop the weekly digest.'))
      .addSubcommand((s) =>
        s
          .setName('digest-ai')
          .setDescription('Add a short AI-written status paragraph to the weekly digest.')
          .addBooleanOption((o) => o.setName('enabled').setDescription('On or off').setRequired(true)),
      )
      .addSubcommand((s) =>
        s
          .setName('deadlines')
          .setDescription('Where deadline reminders and the upcoming board post.')
          .addChannelOption((o) =>
            o.setName('channel').setDescription('Deadlines channel').setRequired(true).addChannelTypes(...TEXT_CHANNELS),
          ),
      )
      .addSubcommand((s) =>
        s
          .setName('timezone')
          .setDescription('Timezone for standups, the digest, and dates you type.')
          .addStringOption((o) => o.setName('zone').setDescription('Like America/New_York').setRequired(true)),
      )
      .addSubcommand((s) => s.setName('jira').setDescription('Connect or disconnect Jira, for sprints and finding people by email.'))
      .addSubcommand((s) => s.setName('show').setDescription('Show Team tools settings.')),

  async run({ interaction, env }) {
    if (!interaction.inCachedGuild()) throw new UserError('Run this in a server.');
    const guildId = interaction.guildId;
    const sub = interaction.options.getSubcommand();
    const reply = (text: string) => interaction.reply({ embeds: [ok(text)], flags: MessageFlags.Ephemeral });

    switch (sub) {
      case 'digest': {
        const channel = postableChannel(interaction, POST_PERMISSIONS);
        const day = interaction.options.getInteger('day') ?? 5;
        const clock = parseClock(interaction.options.getString('time') ?? '17:00');
        const at = await configureDigest(guildId, { channelId: channel.id, day, clock });
        await reply(`The weekly digest posts in ${channel} every ${weekdayLabel(day)}.${next(at)}`);
        return;
      }
      case 'digest-off':
        await disableDigest(guildId);
        await reply('The weekly digest is off.');
        return;
      case 'digest-ai': {
        const enabled = interaction.options.getBoolean('enabled', true);
        await updateSettings(guildId, { aiDigest: enabled });
        const warn = enabled && !env.gemini ? " Heads up: GEMINI_API_KEY isn't set, so it'll be skipped." : '';
        await reply(`The AI status paragraph is ${enabled ? 'on' : 'off'}.${warn}`);
        return;
      }
      case 'deadlines': {
        const channel = postableChannel(interaction, EDIT_PERMISSIONS);
        await updateSettings(guildId, { deadlineChannelId: channel.id, boardMessageId: null });
        await refreshBoard(interaction.client, guildId);
        await reply(`Deadline reminders and the upcoming board post in ${channel}.`);
        return;
      }
      case 'timezone': {
        const zone = interaction.options.getString('zone', true).trim();
        if (!isValidTimeZone(zone)) {
          throw new UserError(`"${zone}" isn't a timezone I know. Use a name like America/New_York or Europe/London.`);
        }
        // New versions retire jobs queued in the old zone; the next ones are queued in the new zone.
        const now = new Date();
        await prisma.$transaction(async (tx) => {
          const current = await getSettings(guildId, tx);
          const updated = await updateSettings(
            guildId,
            { timezone: zone, standupVersion: current.standupVersion + 1, digestVersion: current.digestVersion + 1 },
            tx,
          );
          await scheduleNextOpen(updated, now, tx);
          await scheduleNextDigest(updated, now, tx);
        });
        await reply(`Timezone set to ${zone}.`);
        return;
      }
      case 'jira':
        await showJira(interaction, env);
        return;
      default: {
        const s = await getSettings(guildId);
        const jira = await findJira(guildId);
        const standup = s.standupChannelId
          ? `<#${s.standupChannelId}> ${formatDays(csvDays(s.standupDays))} at ${s.standupTime}, summary after ${s.standupWindowHours}h`
          : 'off (turn on with /standup config)';
        const lines = [
          `**Timezone** ${s.timezone}`,
          `**Standups** ${standup}`,
          `**Digest** ${s.digestChannelId ? `<#${s.digestChannelId}> ${weekdayLabel(s.digestDay)} at ${s.digestTime}${s.aiDigest ? ', with AI summary' : ''}` : 'off'}`,
          `**Deadlines** ${s.deadlineChannelId ? `<#${s.deadlineChannelId}>` : 'no channel, so no reminders'}`,
          `**Jira** ${jira ? siteLabel({ name: jira.siteName, url: jira.siteUrl }) : 'not connected (connect with /config team jira)'}`,
          `**Team** ${await prisma.sdMember.count({ where: { guildId } })} linked`,
        ];
        await interaction.reply({ embeds: [info(lines.join('\n'), 'Team tools')], flags: MessageFlags.Ephemeral });
      }
    }
  },

  async view(guildId) {
    const s = await getSettings(guildId);
    const team = await prisma.sdMember.count({ where: { guildId } });
    return [
      `${team} linked`,
      s.standupChannelId ? `standups ${formatDays(csvDays(s.standupDays))} ${s.standupTime}` : 'standups off',
      s.digestChannelId ? `digest ${weekdayLabel(s.digestDay)} ${s.digestTime}` : 'digest off',
      (await findJira(guildId)) ? 'Jira connected' : 'Jira not connected',
    ].join(' · ');
  },
});
