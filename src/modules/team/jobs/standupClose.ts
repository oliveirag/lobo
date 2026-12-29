import { z } from 'zod';
import { job } from '../../../core/define.js';
import { isModuleEnabled } from '../../../core/guildConfig.js';
import team from '../index.js';
import { JOBS } from '../lib/schedule.js';
import { closeQuietly, closeStandup } from '../lib/standups.js';

const payloadSchema = z.object({ standupId: z.number().int() });

export default job({
  type: JOBS.standupClose,
  async run(payload, { client, guildId }) {
    const { standupId } = payloadSchema.parse(payload);
    if (guildId && !(await isModuleEnabled(guildId, team))) await closeQuietly(standupId);
    else await closeStandup(client, standupId);
  },
  async missed(payload) {
    await closeQuietly(payloadSchema.parse(payload).standupId);
  },
});
