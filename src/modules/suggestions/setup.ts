import { ChannelType } from 'discord.js';
import { setupSection } from '../../core/define.js';
import { EDIT_PERMISSIONS } from '../../core/post.js';
import { prisma } from '../../db.js';

const settings = (guildId: string) => prisma.suggestionSettings.findUnique({ where: { guildId } });

export default setupSection({
  about: 'Ideas from `/suggest`, with votes and a discussion thread.',
  channel: {
    what: 'Suggestions',
    types: [ChannelType.GuildText],
    async permissions(guildId) {
      const threads = (await settings(guildId))?.threads ?? true;
      return threads ? [...EDIT_PERMISSIONS, 'CreatePublicThreads'] : EDIT_PERMISSIONS;
    },
    async current(guildId) {
      const id = (await settings(guildId))?.channelId;
      return id ? [id] : [];
    },
    async choose(_client, guildId, channelId) {
      await prisma.suggestionSettings.upsert({ where: { guildId }, create: { guildId, channelId }, update: { channelId } });
    },
  },
});
