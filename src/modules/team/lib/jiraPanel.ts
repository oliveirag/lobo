import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  escapeMarkdown,
  type EmbedBuilder,
} from 'discord.js';
import { info } from '../../../core/embeds.js';
import type { Site } from './atlassian.js';

export const JIRA_PREFIX = 'jira:';
export const CODE_ID = `${JIRA_PREFIX}code`;
export const SITE_ID = `${JIRA_PREFIX}site`;
export const DISCONNECT_ID = `${JIRA_PREFIX}disconnect`;

/** Discord's limit for a menu. */
const MAX_SITES = 25;

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export const siteLabel = ({ name, url }: Pick<Site, 'name' | 'url'>): string => `**${escapeMarkdown(clip(name, 100))}** (${url})`;

export interface Panel {
  /** What is connected now, in a sentence. */
  status: string;
  connected: boolean;
  /** Where to sign in. Null when connecting isn't available. */
  link: string | null;
}

export function renderPanel({ status, connected, link }: Panel): { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[] } {
  const lines = [status];
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (link) {
    lines.push(
      '',
      `1. Press **Connect Jira** and sign in at Atlassian${connected ? ' to reconnect or change the site' : ''}. The link is only for you, works once, and lasts 10 minutes.`,
      '2. The page then shows a code. Press **Enter code** here and type it in.',
      '',
      "I only get read access. Members can only see sprints of projects this server follows, and anyone with Manage Server can change which ones those are.",
    );
    row.addComponents(
      new ButtonBuilder().setURL(link).setLabel('Connect Jira').setStyle(ButtonStyle.Link),
      new ButtonBuilder().setCustomId(CODE_ID).setLabel('Enter code').setStyle(ButtonStyle.Primary),
    );
  }
  if (connected) {
    row.addComponents(new ButtonBuilder().setCustomId(DISCONNECT_ID).setLabel('Disconnect').setStyle(ButtonStyle.Danger));
  }
  return { embeds: [info(lines.join('\n'), 'Jira')], components: row.components.length > 0 ? [row] : [] };
}

export function codeModal(): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(CODE_ID)
    .setTitle('Connect Jira')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Code from the page')
        .setDescription('Only enter a code you got by signing in yourself.')
        .setTextInputComponent(
          new TextInputBuilder().setCustomId('code').setStyle(TextInputStyle.Short).setPlaceholder('ABCD-EFGH').setRequired(true).setMaxLength(20),
        ),
    );
}

export function siteMenu(sites: Site[]): { embeds: EmbedBuilder[]; components: ActionRowBuilder<StringSelectMenuBuilder>[] } {
  const more = sites.length > MAX_SITES ? ` These are the first ${MAX_SITES} of ${sites.length}.` : '';
  const menu = new StringSelectMenuBuilder()
    .setCustomId(SITE_ID)
    .setPlaceholder('Pick a site')
    .addOptions(sites.slice(0, MAX_SITES).map((s) => ({ label: clip(s.name, 100), description: clip(s.url, 100), value: s.cloudId })));
  return {
    embeds: [info(`Your account has several Jira sites. Pick the one for this server.${more}`, 'Jira')],
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
  };
}
