import { Events, type Guild } from 'discord.js';
import { event } from '../../../core/define.js';
import { greetNewServers } from '../lib/hello.js';

// Also how a join arrives when it happened while lobo was reconnecting.
export default event({
  name: Events.GuildAvailable,
  run: (guild: Guild) => greetNewServers(guild.client, [guild]),
});
