import { Events, type Guild } from 'discord.js';
import { event } from '../../../core/define.js';
import { greetNewServers } from '../lib/hello.js';

export default event({
  name: Events.GuildCreate,
  run: (guild: Guild) => greetNewServers(guild.client, [guild], guild),
});
