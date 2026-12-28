import { RESTJSONErrorCodes } from 'discord.js';
import { z } from 'zod';
import { job } from '../../../core/define.js';
import { log } from '../../../core/log.js';
import { scheduleJob } from '../../../core/scheduler.js';
import { prisma } from '../../../db.js';
import { JOB_TEMPROLE } from '../lib/autoroles.js';

const payloadSchema = z.object({ userId: z.string(), roleId: z.string(), retries: z.number().int().default(0) });

// Nothing to undo if they left or the role is gone.
const GONE = new Set<unknown>([RESTJSONErrorCodes.UnknownMember, RESTJSONErrorCodes.UnknownRole, RESTJSONErrorCodes.UnknownGuild]);

// Discord puts lobo's own role at the bottom when he's added back to a server. Until someone drags it up, he can't take
// away the roles above it, so he tries every hour for a week.
const RETRY_MS = 60 * 60_000;
const MAX_RETRIES = 7 * 24;

/** Whether someone gave them the role again since, with an end of its own. */
async function givenAgain(guildId: string, userId: string, roleId: string): Promise<boolean> {
  const waiting = await prisma.job.findMany({ where: { guildId, type: JOB_TEMPROLE, status: 'pending' }, select: { payload: true } });
  return waiting.map((j) => payloadSchema.parse(JSON.parse(j.payload))).some((p) => p.userId === userId && p.roleId === roleId);
}

export default job({
  type: JOB_TEMPROLE,
  missed: 'run',
  async run(payload, { client, guildId }) {
    const { userId, roleId, retries } = payloadSchema.parse(payload);
    if (!guildId) return;
    if (retries > 0 && (await givenAgain(guildId, userId, roleId))) return;
    try {
      const guild = await client.guilds.fetch(guildId);
      const member = await guild.members.fetch(userId);
      if (member.roles.cache.has(roleId)) await member.roles.remove(roleId, 'Temp role ended');
    } catch (error) {
      const { code } = error as { code?: unknown };
      if (GONE.has(code)) return;
      if (code !== RESTJSONErrorCodes.MissingPermissions || retries >= MAX_RETRIES) throw error;
      if (retries === 0) log.warn(`can't end a temp role in server ${guildId} yet: lobo's role is too low, or he can't manage roles`);
      await scheduleJob(JOB_TEMPROLE, new Date(Date.now() + RETRY_MS), { userId, roleId, retries: retries + 1 }, guildId);
    }
  },
});
