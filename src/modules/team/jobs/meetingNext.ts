import { z } from 'zod';
import { job } from '../../../core/define.js';
import { isModuleEnabled } from '../../../core/guildConfig.js';
import team from '../index.js';
import { parkWeekly, rollWeekly, wakeWeekly } from '../lib/meetings.js';
import { JOBS } from '../lib/schedule.js';
import { getSettings } from '../lib/settings.js';

const payloadSchema = z.object({ meetingId: z.number().int() });

// Runs when a weekly meeting starts and posts next week's copy, so RSVPs open a week ahead. While Team tools is off, it
// only waits for the next date.
export default job({
  type: JOBS.meetingNext,
  missed: 'run',
  async run(payload, { client, guildId }) {
    const { meetingId } = payloadSchema.parse(payload);
    if (!guildId) return;
    const { timezone } = await getSettings(guildId);
    if (await isModuleEnabled(guildId, team)) {
      await rollWeekly(client, meetingId, timezone);
      return;
    }
    await parkWeekly(meetingId, timezone);
    // Someone may have turned Team tools on just before this was parked.
    if (await isModuleEnabled(guildId, team)) await wakeWeekly(guildId);
  },
});
