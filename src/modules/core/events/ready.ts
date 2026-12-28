import { Events, GatewayDispatchEvents, type Client, type GatewayReadyDispatchData } from 'discord.js';
import { event } from '../../../core/define.js';
import { dropUnnamed } from '../lib/removal.js';
import { checkServers } from '../lib/servers.js';

const EVERY_MS = 60 * 60_000;

// What happened while lobo was off, and then whatever he misses while running.
export default event({
  name: Events.ClientReady,
  once: true,
  async run(client: Client<true>) {
    // A removal during a longer break in the connection comes without an event, so look right after it.
    client.ws.on(GatewayDispatchEvents.Ready, ({ guilds }: GatewayReadyDispatchData) => {
      dropUnnamed(client, new Set(guilds.map((g) => g.id)));
    });
    client.on(Events.ShardReady, () => checkServers(client));
    setInterval(() => void checkServers(client), EVERY_MS).unref();
    await checkServers(client, true);
  },
});
