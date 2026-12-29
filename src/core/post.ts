import {
  RESTJSONErrorCodes,
  type Client,
  type GuildBasedChannel,
  type Message,
  type MessageCreateOptions,
  type MessageEditOptions,
  type PermissionsString,
} from 'discord.js';
import { log } from './log.js';

/** What lobo needs in a channel to post there. */
export const POST_PERMISSIONS: PermissionsString[] = ['ViewChannel', 'SendMessages', 'EmbedLinks'];
/** The same, where he also updates his posts later. `editIn` looks them up first. */
export const EDIT_PERMISSIONS: PermissionsString[] = [...POST_PERMISSIONS, 'ReadMessageHistory'];

/** "ViewChannel" is "View Channel" in Discord's settings. */
const readable = (permission: string): string => permission.replace(/(?<=[a-z])(?=[A-Z])/g, ' ');

/** "a, b and c" */
export const joinWords = (items: string[]): string =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/** Why lobo can't post in a channel, or null if he can. */
export function whyCantPost(channel: GuildBasedChannel, needed: PermissionsString[]): string | null {
  const missing = channel.permissionsFor(channel.client.user)?.missing(needed) ?? needed;
  return missing.length > 0 ? `I can't post in ${channel}. I'm missing ${joinWords(missing.map(readable))} there.` : null;
}

// Errors that retrying won't fix: the channel or message is gone, or the bot lost access.
const PERMANENT = new Set<unknown>([
  RESTJSONErrorCodes.UnknownChannel,
  RESTJSONErrorCodes.UnknownMessage,
  RESTJSONErrorCodes.MissingAccess,
  RESTJSONErrorCodes.MissingPermissions,
]);

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

export const isPermanent = (error: unknown): boolean => PERMANENT.has(codeOf(error));

/** Sends to a channel. Returns null (and logs) when the channel is gone or off limits; other errors throw so jobs retry. */
export async function sendTo(client: Client, channelId: string, message: MessageCreateOptions): Promise<Message | null> {
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isSendable()) {
      log.warn(`can't post in channel ${channelId}`);
      return null;
    }
    return await channel.send(message);
  } catch (error) {
    if (!isPermanent(error)) throw error;
    log.warn(`can't post in channel ${channelId}`, error);
    return null;
  }
}

/** Edits a message the bot posted. Returns false when it's gone or off limits. */
export async function editIn(
  client: Client,
  channelId: string,
  messageId: string,
  edit: MessageEditOptions,
): Promise<boolean> {
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isTextBased()) return false;
    const message = await channel.messages.fetch(messageId);
    await message.edit(edit);
    return true;
  } catch (error) {
    if (!isPermanent(error)) throw error;
    return false;
  }
}
