import { ChannelType } from 'discord.js';
import { setupSection } from '../../core/define.js';
import { POST_PERMISSIONS } from '../../core/post.js';
import { LOG_KINDS, getRoutes, setRoute } from './lib/routes.js';

export default setupSection({
  about: 'Message edits and deletes, joins and leaves, role changes, voice, and moderation cases.',
  channel: {
    what: 'Logs',
    types: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
    permissions: async () => POST_PERMISSIONS,
    current: async (guildId) => [...new Set((await getRoutes(guildId)).values())],
    /** Moves the kinds that are on, or turns on every kind when none is. */
    async choose(_client, guildId, channelId) {
      const on = [...(await getRoutes(guildId)).keys()];
      for (const kind of on.length > 0 ? on : LOG_KINDS) await setRoute(guildId, kind, channelId);
    },
  },
  async more({ guildId }) {
    const routes = await getRoutes(guildId);
    if (routes.size === 0) return ['Picking one logs everything there. `/config logs` can split it up later.'];
    const off = LOG_KINDS.filter((kind) => !routes.has(kind));
    return [
      ...(new Set(routes.values()).size > 1 ? ['Picking one moves them all there.'] : []),
      ...(off.length > 0 ? [`Off: ${off.join(', ')}. Turn one on with \`/config logs set\`.`] : []),
    ];
  },
});
