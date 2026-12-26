import { setupSection } from '../../core/define.js';
import type { Env } from '../../env.js';
import { canConnect, howToConnect, isConnected } from './lib/connections.js';
import { SOURCE_LABEL, listFeeds } from './lib/feeds.js';
import type { FeedSource } from './lib/types.js';

const UNIT: Record<FeedSource, string> = { github: 'repo', jira: 'project' };

async function sourceLine(env: Env, guildId: string, source: FeedSource, count: number): Promise<string> {
  const label = `**${SOURCE_LABEL[source]}**:`;
  if (count === 0) return `${label} ${canConnect(env) ? 'nothing followed yet.' : howToConnect(env, source)}`;
  const followed = `${label} ${count} ${UNIT[source]}${count === 1 ? '' : 's'}`;
  if (await isConnected(env, guildId, source)) return `${followed}. See where they post with \`/config dev list\`.`;
  return `${followed}, but nothing arrives. ${howToConnect(env, source)}`;
}

export default setupSection({
  about: 'Activity from your repos and Jira projects, posted in a channel.',
  async more({ guildId, env }) {
    const feeds = await listFeeds(guildId);
    const line = (source: FeedSource) => sourceLine(env, guildId, source, feeds.filter((f) => f.source === source).length);
    return [
      '1. Run `/config dev add` with the repo or project and a channel.',
      '2. I reply only to you, with an address and a secret. Paste them into GitHub or Jira.',
      '',
      await line('github'),
      await line('jira'),
      '',
      'This only posts updates. `/sprint` needs its own Jira sign-in, which is under Team tools.',
    ];
  },
});
