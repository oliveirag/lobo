import { Events, type Client } from 'discord.js';
import { event } from '../../../core/define.js';
import { greetNewServers } from '../lib/hello.js';

// Joins that happened while lobo was off.
export default event({
  name: Events.ClientReady,
  once: true,
  run: (client: Client<true>) => greetNewServers(client, client.guilds.cache.values()),
});
