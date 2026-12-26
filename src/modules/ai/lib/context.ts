import type { Env } from '../../../env.js';
import { isModuleEnabled } from '../../../core/guildConfig.js';
import { log } from '../../../core/log.js';
import { prisma } from '../../../db.js';
import { clip } from '../../dev/lib/text.js';
import team from '../../team/index.js';
import { upcomingWithin } from '../../team/lib/deadlines.js';
import { followedSprint } from '../../team/lib/followedSprint.js';
import { connectedJira } from '../../team/lib/jiraConnection.js';
import { sprintSummaryLine } from '../../team/lib/sprint.js';
import { feedKeys } from '../../team/lib/stats.js';
import { block } from './persona.js';

export const HISTORY_LIMIT = 15;
const HISTORY_CHARS = 4_000;
const LINE_CHARS = 400;
const NAME_CHARS = 100;

/** Lobo's own lines carry no name, so taking his name doesn't help a member pass for him. His lines can still quote members. */
export type ChatLine = { from: 'lobo'; text: string } | { from: 'member'; name: string; text: string };

const oneLine = (text: string, max: number): string => clip(text.replace(/\s+/g, ' ').trim(), max);

/** Oldest first. Keeps the newest lines that fit. */
export function recentChat(lines: readonly ChatLine[]): ChatLine[] {
  const out: ChatLine[] = [];
  let used = 0;
  for (const line of lines.toReversed()) {
    const text = oneLine(line.text, LINE_CHARS);
    if (!text) continue;
    used += text.length + (line.from === 'member' ? line.name.length : 0);
    if (used > HISTORY_CHARS) break;
    out.unshift({ ...line, text });
  }
  return out;
}

/** What the server is up to, and then what the member wants. */
export function buildPrompt(snapshot: Snapshot, history: readonly ChatLine[], asker: string, question: string): string {
  const chat = recentChat(history);
  const data = block('server_data', { ...snapshot, ...(chat.length > 0 ? { chat } : {}) });
  const call = block('call', { name: asker, message: question.trim() || '(just pinged you)' });
  return `${data}\n\n${call}`;
}

export interface Snapshot {
  today?: string;
  sprint?: { name: string; progress: string; open: { key: string; title: string; status: string; assignee: string }[] };
  deadlines?: { title: string; due: string }[];
  /** Newest first. */
  activity?: { kind: string; by: string; title: string }[];
}

/**
 * A short, read-only view of the team's project for the AI: sprint, deadlines, recent dev activity.
 * Empty when the server doesn't track anything. Each part is best-effort.
 */
export async function projectSnapshot(guildId: string, env: Env, now = new Date()): Promise<Snapshot> {
  const found: Snapshot = {};
  const keys = await feedKeys(guildId);

  if (keys.jira.length === 1) {
    try {
      // Managers turn Team tools off to stop using their Jira login, so chat can't keep using it.
      const jira = (await isModuleEnabled(guildId, team)) ? await connectedJira(env, guildId) : null;
      const sprint = jira && (await followedSprint(jira, guildId, keys.jira[0]!));
      if (sprint) {
        const open = sprint.issues
          .filter((i) => i.category !== 'done')
          .slice(0, 12)
          .map((i) => ({
            key: i.key,
            title: oneLine(i.summary, 80),
            status: oneLine(i.status, NAME_CHARS),
            assignee: oneLine(i.assigneeName ?? 'unassigned', NAME_CHARS),
          }));
        found.sprint = { name: oneLine(sprint.name, NAME_CHARS), progress: sprintSummaryLine(sprint).replace(/^[▰▱]+ /, ''), open };
      }
    } catch (error) {
      log.warn('ai: sprint snapshot failed', error);
    }
  }

  const deadlines = await upcomingWithin(guildId, now, 14);
  if (deadlines.length > 0) {
    found.deadlines = deadlines.slice(0, 8).map((d) => ({ title: d.title, due: `${d.dueAt.toISOString().slice(0, 16)}Z` }));
  }

  const repoKeys = [...keys.github, ...keys.jira];
  if (repoKeys.length > 0) {
    const events = await prisma.feedEvent.findMany({
      where: { guildId, key: { in: repoKeys } },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    if (events.length > 0) {
      found.activity = events.map((e) => ({
        kind: e.kind,
        by: oneLine(e.actorName ?? e.actor ?? 'someone', NAME_CHARS),
        title: oneLine(e.title, 100),
      }));
    }
  }

  return Object.keys(found).length > 0 ? { today: now.toISOString().slice(0, 10), ...found } : {};
}
