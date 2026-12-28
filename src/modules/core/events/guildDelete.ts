import { Events, type Guild } from 'discord.js';
import { event } from '../../../core/define.js';
import { log } from '../../../core/log.js';
import { noteRemoval } from '../lib/removal.js';

// Discord sends this when lobo is kicked or banned, leaves, or the server is deleted. An outage is GuildUnavailable instead.
export default event({
  name: Events.GuildDelete,
  async run(guild: Guild) {
    log.info(`removed from server ${guild.id}`);
    await noteRemoval(guild.client, guild.id);
  },
});
