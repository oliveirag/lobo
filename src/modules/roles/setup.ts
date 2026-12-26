import { setupSection } from '../../core/define.js';
import { prisma } from '../../db.js';

export default setupSection({
  about: 'Panels and reactions people pick roles from, and `/role`.',
  async status(guildId) {
    const count = await prisma.autoRole.count({ where: { guildId } });
    if (count === 0) return 'New members get no role. Choose one with `/config roles autorole-add`.';
    return `New members or bots get ${count} role${count === 1 ? '' : 's'}.`;
  },
});
