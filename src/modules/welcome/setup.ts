import { ChannelType } from 'discord.js';
import { setupSection } from '../../core/define.js';
import { POST_PERMISSIONS } from '../../core/post.js';
import { getWelcome, updateWelcome } from './lib/greet.js';

export default setupSection({
  about: 'Greets new members in a channel.',
  channel: {
    what: 'Welcome messages',
    types: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
    permissions: async () => POST_PERMISSIONS,
    async current(guildId) {
      const id = (await getWelcome(guildId))?.joinChannelId;
      return id ? [id] : [];
    },
    async choose(_client, guildId, channelId) {
      await updateWelcome(guildId, { joinChannelId: channelId });
    },
  },
  async more({ guildId }) {
    const settings = await getWelcome(guildId);
    return [
      'Change the message with `/config welcome join`.',
      `When someone leaves: ${settings?.leaveChannelId ? `posts in <#${settings.leaveChannelId}>` : 'nothing. Add a message with `/config welcome leave`'}.`,
      `Private message to new members: ${settings?.dmMessage ? 'on' : 'off. Add one with `/config welcome dm`'}.`,
    ];
  },
});
