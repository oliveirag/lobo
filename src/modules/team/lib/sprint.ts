import type { EmbedBuilder } from 'discord.js';
import { info } from '../../../core/embeds.js';
import { MAX_TITLE, clip, plain } from '../../dev/lib/text.js';
import type { SprintIssue, SprintSnapshot, StatusCategory } from './jiraApi.js';
import { stamp } from './time.js';

const PER_SECTION = 8;
/** Discord's limit for one field. */
const MAX_FIELD = 1_024;

export function progressBar(done: number, total: number, width = 14): string {
  if (total === 0) return '▱'.repeat(width);
  const filled = Math.round((done / total) * width);
  return '▰'.repeat(filled) + '▱'.repeat(width - filled);
}

/** Up to `max` characters as people see them. Making them plain can take twice the room. */
const plainStart = (text: string, max: number, opts?: { lines: boolean }): string => plain(clip(text, max), 2 * max, opts);

function person(id: string, name: string | null | undefined, assignees: ReadonlyMap<string, string>): string {
  const userId = assignees.get(id);
  return userId ? `<@${userId}>` : (plainStart(name ?? '', 50) || 'someone');
}

function issueLine(issue: SprintIssue, baseUrl: string, assignees: ReadonlyMap<string, string>): string {
  const who = issue.assigneeId ? person(issue.assigneeId, issue.assigneeName, assignees) : 'unassigned';
  return `[${issue.key}](${baseUrl}/browse/${issue.key}) ${plainStart(issue.summary, 60)} · ${who}`;
}

/** Whole lines only, because a cut could leave half a link. `hidden` is how many were left out already. */
function fit(lines: string[], hidden = 0): string {
  for (let shown = lines.length; ; shown--) {
    const left = hidden + lines.length - shown;
    const text = [...lines.slice(0, shown), ...(left > 0 ? [`…and ${left} more`] : [])].join('\n');
    if (text.length <= MAX_FIELD || shown === 0) return text;
  }
}

function section(issues: SprintIssue[], baseUrl: string, assignees: ReadonlyMap<string, string>): string {
  if (issues.length === 0) return '-';
  const lines = issues.slice(0, PER_SECTION).map((i) => issueLine(i, baseUrl, assignees));
  return fit(lines, issues.length - lines.length);
}

export function sprintCounts(issues: SprintIssue[]): Record<StatusCategory, number> {
  const counts: Record<StatusCategory, number> = { new: 0, indeterminate: 0, done: 0 };
  for (const i of issues) counts[i.category]++;
  return counts;
}

export function sprintSummaryLine(sprint: SprintSnapshot): string {
  const counts = sprintCounts(sprint.issues);
  const total = sprint.issues.length;
  const pct = total === 0 ? 0 : Math.round((counts.done / total) * 100);
  return `${progressBar(counts.done, total)} ${counts.done}/${total} done (${pct}%)`;
}

/** `assignees` maps Jira accountId to Discord user id, so linked people get mentioned. */
export function renderSprint(
  sprint: SprintSnapshot,
  projectKey: string,
  baseUrl: string,
  assignees: ReadonlyMap<string, string>,
): EmbedBuilder {
  const lines = [sprintSummaryLine(sprint)];
  if (sprint.endDate) lines.push(`**Ends** ${stamp(sprint.endDate, 'D')} (${stamp(sprint.endDate, 'R')})`);
  const goal = plainStart(sprint.goal ?? '', 300, { lines: true });
  if (goal) lines.push(`**Goal** ${goal}`);

  const by = (c: StatusCategory) => sprint.issues.filter((i) => i.category === c);
  const suffix = ` · ${projectKey}`;
  const title = `${plain(sprint.name, MAX_TITLE - suffix.length)}${suffix}`;
  const embed = info(lines.join('\n'), title).setFooter({ text: new URL(baseUrl).host }).addFields(
    { name: `To do (${by('new').length})`, value: section(by('new'), baseUrl, assignees) },
    { name: `In progress (${by('indeterminate').length})`, value: section(by('indeterminate'), baseUrl, assignees) },
    { name: `Done (${by('done').length})`, value: section(by('done'), baseUrl, assignees) },
  );

  const people = new Map<string, { name: string | null; done: number; total: number }>();
  for (const i of sprint.issues) {
    if (!i.assigneeId) continue;
    const row = people.get(i.assigneeId) ?? { name: i.assigneeName, done: 0, total: 0 };
    row.total++;
    if (i.category === 'done') row.done++;
    people.set(i.assigneeId, row);
  }
  if (people.size > 0) {
    const rows = [...people.entries()]
      .sort((a, b) => b[1].total - a[1].total)
      .map(([id, r]) => `${person(id, r.name, assignees)} ${r.done}/${r.total}`);
    embed.addFields({ name: 'By person', value: fit(rows) });
  }
  return embed;
}
