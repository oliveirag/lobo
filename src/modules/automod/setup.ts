import { setupSection } from '../../core/define.js';
import { getAutomod } from './lib/settings.js';

export default setupSection({
  about: 'Deletes spam, invites, banned words and more.',
  async status(guildId) {
    const { rules } = await getAutomod(guildId);
    if (rules.size === 0) return 'No rules on, so it does nothing. Turn one on with `/config automod rule`.';
    return `Rules on: ${[...rules.keys()].join(', ')}.`;
  },
});
