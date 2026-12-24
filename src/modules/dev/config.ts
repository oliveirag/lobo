import { ChannelType, MessageFlags, PermissionFlagsBits, type ChatInputCommandInteraction } from 'discord.js';
import { configSection } from '../../core/define.js';
import { info, ok } from '../../core/embeds.js';
import { UserError } from '../../core/errors.js';
import { log } from '../../core/log.js';
import { prisma } from '../../db.js';
import { connect, howToConnect, isConnected, reconnect, reconnectCommand, type Webhook } from './lib/connections.js';
import { SOURCE_LABEL, addFeed, canPost, describeFeeds, findFeed, listFeeds, removeFeed, requireRoomForFeed } from './lib/feeds.js';
import { getFailureRole, mentionProblem, setFailureRole } from './lib/settings.js';
import type { FeedSource } from './lib/types.js';

const SOURCES = [
  { name: 'GitHub', value: 'github' },
  { name: 'Jira', value: 'jira' },
];

/** What a manager reads next to a webhook, in each source's own words. */
interface Instructions {
  /** What the source calls the address. */
  urlName: string;
  /** `keys` are the repos or projects the server follows. */
  steps(keys: string[]): string[];
  scope: string;
  added(key: string, channel: string): string;
  /** After a reconnect. */
  replaced: string;
  /** After a reconnect in a server that follows nothing yet. */
  replacedButUnused: string;
  /** What else a reconnect means updating. */
  alsoUpdate: string;
}

const INSTRUCTIONS: Record<FeedSource, Instructions> = {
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
      '1. In Jira, open Settings → System → WebHooks. Only a Jira admin can. Create a webhook, or edit mine if it\'s already there.',
      '2. Paste the URL and the secret from below.',
      `3. Set the JQL filter to \`${jiraFilter(keys)}\`, so Jira doesn't send me your other projects.`,
      '4. Under Issue, pick only created and updated.',
      "5. Save it, then create or move an issue. Jira doesn't send a test, so that's how you see that it reaches me.",
    ],
    scope: 'One webhook in Jira covers every project this server follows.',
    added: (key, channel) => `Jira **${key}** posts in ${channel} once this server's webhook is in Jira:`,
    replaced: "This is the server's new Jira webhook. Any earlier one from me stopped working, so replace its URL and secret:",
    replacedButUnused:
      "This is the server's new Jira webhook. It doesn't follow any projects yet, so run `/config dev add` for each one too:",
    alsoUpdate: 'so the webhook in Jira would need the new ones',
  },
};

/** Quoted, because a project key can also be a JQL keyword. */
function jiraFilter(keys: string[]): string {
  return `project in (${(keys.length > 0 ? keys : ['APP']).map((key) => `"${key}"`).join(', ')})`;
}

async function followedKeys(guildId: string, source: FeedSource): Promise<string[]> {
  return (await listFeeds(guildId)).filter((f) => f.source === source).map((f) => f.key);
}

/** The only place an address and secret are shown, and only to the manager who asked. */
async function showWebhook(
  interaction: ChatInputCommandInteraction,
  { url, secret }: Webhook,
  { source, keys, intro, ifHidden }: { source: FeedSource; keys: string[]; intro: string; ifHidden: string },
): Promise<void> {
  const { urlName, steps, scope } = INSTRUCTIONS[source];
  const embed = ok([intro, '', ...steps(keys), '', `${scope} Keep both values private.`].join('\n')).addFields(
    { name: urlName, value: `\`\`\`\n${url}\n\`\`\`` },
    { name: 'Secret', value: `\`\`\`\n${secret}\n\`\`\`` },
  );
  try {
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  } catch (error) {
    // Discord's error carries the whole reply, secret included, so only its code can be logged.
    log.warn(`couldn't show a webhook secret to a manager (Discord error ${String((error as { code?: unknown }).code)})`);
    throw new UserError(`I couldn't show you the address and secret. ${ifHidden}`);
  }
}

export default configSection({
  build: (g) =>
    g
      .addSubcommand((s) =>
        s
          .setName('add')
          .setDescription('Post a GitHub repo or Jira project to a channel.')
          .addStringOption((o) =>
            o.setName('source').setDescription('Where events come from').setRequired(true).addChoices(...SOURCES),
          )
          .addStringOption((o) =>
            o.setName('target').setDescription('GitHub owner/repo or Jira project key').setRequired(true),
          )
          .addChannelOption((o) =>
            o
              .setName('channel')
              .setDescription('Channel to post in')
              .setRequired(true)
              .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
          ),
      )
      .addSubcommand((s) =>
        s
          .setName('remove')
          .setDescription('Stop posting a repo or project.')
          .addStringOption((o) =>
            o.setName('source').setDescription('Where events come from').setRequired(true).addChoices(...SOURCES),
          )
          .addStringOption((o) =>
            o.setName('target').setDescription('GitHub owner/repo or Jira project key').setRequired(true),
          ),
      )
      .addSubcommand((s) =>
        s
          .setName('reconnect')
          .setDescription('Get a new webhook address and secret. The old ones stop working right away.')
          .addStringOption((o) =>
            o.setName('source').setDescription('What to reconnect').setRequired(true).addChoices(...SOURCES),
          ),
      )
      .addSubcommand((s) => s.setName('list').setDescription('Show where each repo and project posts.'))
      .addSubcommand((s) =>
        s
          .setName('failure-ping')
          .setDescription('Ping a role when a GitHub workflow fails. Leave role empty to stop.')
          .addRoleOption((o) => o.setName('role').setDescription('Role to ping')),
      ),

  async run({ interaction, env }) {
    if (!interaction.inCachedGuild()) throw new UserError('Run this in a server.');
    const guildId = interaction.guildId;
    const sub = interaction.options.getSubcommand();

    if (sub === 'failure-ping') {
      const role = interaction.options.getRole('role');
      if (!role) {
        await setFailureRole(guildId, null);
        await interaction.reply({ embeds: [ok('Failed workflows won\'t ping anyone now.')], flags: MessageFlags.Ephemeral });
        return;
      }
      const canMentionAll = interaction.guild.members.me?.permissions.has(PermissionFlagsBits.MentionEveryone) ?? false;
      const problem = mentionProblem(role, canMentionAll);
      if (problem) throw new UserError(problem);
      await setFailureRole(guildId, role.id);
      await interaction.reply({ embeds: [ok(`Failed workflows will ping ${role}.`)], flags: MessageFlags.Ephemeral });
      return;
    }

    if (sub === 'list') {
      const roleId = await getFailureRole(guildId);
      const feeds = await listFeeds(guildId);
      const lines = [describeFeeds(feeds)];
      for (const source of new Set(feeds.map((f) => f.source as FeedSource))) {
        if (await isConnected(env, guildId, source)) continue;
        lines.push(`${SOURCE_LABEL[source]} isn't connected, so nothing posts from it. ${howToConnect(env, source)}`);
      }
      lines.push(`Failure ping: ${roleId ? `<@&${roleId}>` : 'off'}`);
      await interaction.reply({ embeds: [info(lines.join('\n\n'), 'Dev feeds')], flags: MessageFlags.Ephemeral });
      return;
    }

    const source = interaction.options.getString('source', true) as FeedSource;
    if (sub === 'reconnect') {
      const webhook = await reconnect(env, guildId, source);
      const keys = await followedKeys(guildId, source);
      const { replaced, replacedButUnused } = INSTRUCTIONS[source];
      const intro = keys.length > 0 ? replaced : replacedButUnused;
      const ifHidden = `The old ones already stopped working, so run ${reconnectCommand(source)} again to get new ones.`;
      await showWebhook(interaction, webhook, { source, keys, intro, ifHidden });
      return;
    }
    const target = interaction.options.getString('target', true);

    if (sub === 'remove') {
      const key = await removeFeed(guildId, source, target);
      await interaction.reply({
        embeds: [ok(`${SOURCE_LABEL[source]} **${key}** won't post here anymore.`)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const channel = interaction.options.getChannel('channel', true, [ChannelType.GuildText, ChannelType.GuildAnnouncement]);
    if (!canPost(channel.permissionsFor(interaction.client.user))) {
      throw new UserError(`I can't post in ${channel}. I need View Channel, Send Messages, and Embed Links there.`);
    }
    const existing = await findFeed(guildId, source, target);
    const moving = existing !== null && existing.channelId !== channel.id;
    if (moving && (await isConnected(env, guildId, source))) {
      const key = await addFeed(guildId, source, target, channel.id);
      await interaction.reply({
        embeds: [ok(`${SOURCE_LABEL[source]} **${key}** now posts in ${channel}. Moved from its old channel.`)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    // Before connecting, so a refused feed doesn't leave a connection nobody was shown.
    if (!existing) await requireRoomForFeed(guildId);
    const webhook = await connect(env, guildId, source);
    const key = await addFeed(guildId, source, target, channel.id);
    const { added, alsoUpdate } = INSTRUCTIONS[source];
    await showWebhook(interaction, webhook, {
      source,
      keys: await followedKeys(guildId, source),
      intro: added(key, `${channel}`),
      ifHidden: `Run the same command again to see them. ${reconnectCommand(source)} replaces them, ${alsoUpdate}.`,
    });
  },

  async view(guildId) {
    const count = await prisma.devFeed.count({ where: { guildId } });
    return count === 0 ? 'no feeds yet' : `${count} feed${count === 1 ? '' : 's'}`;
  },
});
