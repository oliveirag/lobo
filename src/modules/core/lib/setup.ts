import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  DiscordjsErrorCodes,
  RESTJSONErrorCodes,
  StringSelectMenuBuilder,
  type EmbedBuilder,
  type Guild,
  type GuildBasedChannel,
  type MessageActionRowComponentBuilder,
  type PermissionsString,
} from 'discord.js';
import { info } from '../../../core/embeds.js';
import { getDisabledModules, isModuleEnabled, setModuleEnabled } from '../../../core/guildConfig.js';
import type { LoadedModule, Registry, SetupChannel } from '../../../core/types.js';
import type { Env } from '../../../env.js';

export const HOME_ID = 'setup:home';
export const FEATURES_ID = 'setup:features';
/** Each followed by the module's name, and the second also by a part that changes. */
export const OPEN_PREFIX = 'setup:open:';
export const CHANNEL_PREFIX = 'setup:channel:';

type Row = ActionRowBuilder<MessageActionRowComponentBuilder>;

export interface Screen {
  embeds: EmbedBuilder[];
  components: Row[];
}

/** Who is looking at /setup, and where. */
export interface Visit {
  registry: Registry;
  env: Env;
  guild: Guild;
  userId: string;
}

const row = (...components: MessageActionRowComponentBuilder[]): Row =>
  new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(components);

const list = (items: string[]): string =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

const titleOf = ({ meta }: LoadedModule): string => meta.title ?? meta.name;
const aboutOf = ({ meta, setup }: LoadedModule): string => setup?.about ?? meta.description;
const hasScreen = ({ setup }: LoadedModule): boolean => Boolean(setup?.channel ?? setup?.more);

/** What a server can turn on or off: what works by itself first, then what needs a channel, then what starts off. */
function features(registry: Registry): LoadedModule[] {
  const rank = (m: LoadedModule): number => (m.meta.startsOff ? 2 : hasScreen(m) ? 1 : 0);
  return registry.modules
    .filter((m) => !m.meta.alwaysOn)
    .sort((x, y) => rank(x) - rank(y) || titleOf(x).localeCompare(titleOf(y)));
}

/** "ViewChannel" is "View Channel" in Discord's settings. */
const readable = (permission: string): string => permission.replace(/(?<=[a-z])(?=[A-Z])/g, ' ');

/** Why lobo can't post in a channel, or null if he can. */
function whyNot(channel: GuildBasedChannel, needed: PermissionsString[]): string | null {
  const missing = channel.permissionsFor(channel.client.user)?.missing(needed) ?? needed;
  return missing.length > 0 ? `✕ I can't post in ${channel}. I'm missing ${list(missing.map(readable))} there.` : null;
}

/** Where it posts now, and what's wrong with those channels. */
async function channelStatus({ what, current, permissions }: SetupChannel, guild: Guild): Promise<{ text: string; ids: string[] }> {
  const saved = await current(guild.id);
  if (saved.length === 0) return { ids: [], text: `${what} need a channel.` };
  const channels = saved.flatMap((id) => guild.channels.cache.get(id) ?? []);
  if (channels.length === 0) return { ids: [], text: `${what} lost their channel, so they don't post. Pick a new one.` };

  const needed = await permissions(guild.id);
  const working = channels.filter((c) => !whyNot(c, needed));
  const lines = [
    ...(working.length > 0 ? [`${what} post in ${list(working.map(String))}.`] : []),
    ...channels.flatMap((c) => whyNot(c, needed) ?? []),
    ...(channels.length < saved.length ? ['✕ Another channel they used is gone.'] : []),
  ];
  return { ids: channels.map((c) => c.id), text: lines.join(' ') };
}

async function featureLine(m: LoadedModule, on: boolean, guild: Guild): Promise<string> {
  const line = `${on ? '●' : '○'} **${titleOf(m)}**: ${aboutOf(m)}`;
  if (!on || !m.setup) return line;
  const { channel, status } = m.setup;
  const now = channel ? (await channelStatus(channel, guild)).text : await status?.(guild.id);
  return now ? `${line}\n└ ${now}` : line;
}

export async function mainScreen({ registry, guild }: Visit, note?: string): Promise<Screen> {
  const all = features(registry);
  const disabled = await getDisabledModules(guild.id, all.map((m) => m.meta));
  const isOn = (m: LoadedModule): boolean => !disabled.has(m.meta.name);
  const lines = [
    ...(note ? [note, ''] : []),
    "Choose what's on in the menu. Changes save right away. Detailed settings are in `/config`.",
    '',
    ...(await Promise.all(all.map((m) => featureLine(m, isOn(m), guild)))),
  ];
  const menu = new StringSelectMenuBuilder()
    .setCustomId(FEATURES_ID)
    .setPlaceholder("What's on")
    .setMinValues(0)
    .setMaxValues(all.length)
    .addOptions(all.map((m) => ({ label: titleOf(m), value: m.meta.name, default: isOn(m) })));
  const buttons = all
    .filter((m) => isOn(m) && hasScreen(m))
    .map((m) => new ButtonBuilder().setCustomId(`${OPEN_PREFIX}${m.meta.name}`).setLabel(titleOf(m)).setStyle(ButtonStyle.Secondary));
  return {
    embeds: [info(lines.join('\n'), 'Set up lobo')],
    // Empty only when lobo's host left every feature out, and Discord refuses an empty menu.
    components: [...(all.length > 0 ? [row(menu)] : []), ...(buttons.length > 0 ? [row(...buttons)] : [])],
  };
}

/** Turns features on or off. `shown` is what the menu had ticked, so what others changed since stays as it is. */
export async function chooseFeatures({ registry, guild }: Visit, shown: ReadonlySet<string>, picked: ReadonlySet<string>): Promise<void> {
  for (const { meta } of features(registry)) {
    const wanted = picked.has(meta.name);
    if (shown.has(meta.name) !== wanted) await setModuleEnabled(guild.id, meta.name, wanted);
  }
}

/** The feature's own screen, or the main one if it's off or gone by now. */
export async function featureScreen(visit: Visit, name: string, note?: string): Promise<Screen> {
  const { guild, userId, env } = visit;
  const m = features(visit.registry).find((f) => f.meta.name === name);
  if (!m || !hasScreen(m)) return mainScreen(visit);
  if (!(await isModuleEnabled(guild.id, m.meta))) {
    return mainScreen(visit, `✕ ${titleOf(m)} is off now, so nothing changed. Turn it on first.`);
  }

  const { channel, more } = m.setup!;
  const lines = [...(note ? [note, ''] : []), aboutOf(m), ''];
  const back = row(new ButtonBuilder().setCustomId(HOME_ID).setLabel('Back').setStyle(ButtonStyle.Secondary));
  const components = [back];
  if (channel) {
    const { text, ids } = await channelStatus(channel, guild);
    lines.push(text);
    const menu = new ChannelSelectMenuBuilder()
      // Discord may not send the same pick from the same menu twice, like after fixing a permission.
      .setCustomId(`${CHANNEL_PREFIX}${name}:${randomUUID()}`)
      .setPlaceholder('Pick a channel')
      .setChannelTypes(channel.types);
    if (ids.length === 1) menu.setDefaultChannels(ids);
    components.unshift(row(menu));
  }
  lines.push(...((await more?.({ guildId: guild.id, userId, env })) ?? []));
  return { embeds: [info(lines.join('\n'), titleOf(m))], components };
}

/**
 * Whether a picked channel is in this server, or is but lobo can't see it. Asks Discord, because discord.js caches any
 * channel a click names, even a deleted one or another server's.
 */
async function lookUp(guild: Guild, channel: GuildBasedChannel): Promise<'here' | 'hidden' | 'gone'> {
  try {
    await guild.channels.fetch(channel.id, { force: true });
    return 'here';
  } catch (error) {
    const { code } = error as { code?: unknown };
    if (code === RESTJSONErrorCodes.MissingAccess) return channel.guildId === guild.id ? 'hidden' : 'gone';
    if (code !== RESTJSONErrorCodes.UnknownChannel && code !== DiscordjsErrorCodes.GuildChannelUnowned) throw error;
    guild.channels.cache.delete(channel.id);
    return 'gone';
  }
}

/** Makes a feature post in a channel, if lobo can. */
export async function chooseChannel(visit: Visit, name: string, channelId: string): Promise<Screen> {
  const { guild } = visit;
  const m = features(visit.registry).find((f) => f.meta.name === name);
  const setting = m?.setup?.channel;
  if (!m || !setting || !(await isModuleEnabled(guild.id, m.meta))) return featureScreen(visit, name);

  // Only this server's own channels, whatever the click says. That comes first, so nothing is said about any other.
  const channel = guild.channels.cache.get(channelId);
  const found = channel && setting.types.includes(channel.type) ? await lookUp(guild, channel) : 'gone';
  const problem = channel && found !== 'gone' ? whyNot(channel, await setting.permissions(guild.id)) : null;
  if (problem) return featureScreen(visit, name, `${problem} Fix that, then pick it again. Nothing changed.`);
  if (!channel || found !== 'here') return featureScreen(visit, name, "✕ I can't find that channel here. Pick another one.");
  await setting.choose(guild.client, guild.id, channel.id);
  return featureScreen(visit, name, `✓ ${setting.what} now post in ${channel}.`);
}
