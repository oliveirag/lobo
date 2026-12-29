import { ChannelType } from 'discord.js';
import { setupSection } from '../../core/define.js';
import { prisma } from '../../db.js';
import { channelPermissions } from './lib/publish.js';

const settings = (guildId: string) => prisma.suggestionSettings.findUnique({ where: { guildId } });

export default setupSection({
  about: 'Ideas from `/suggest`, with votes and a discussion thread.',
  channel: {
    what: 'Suggestions',
    types: [ChannelType.GuildText],
    async permissions(guildId) {
      return channelPermissions((await settings(guildId))?.threads ?? true);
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
