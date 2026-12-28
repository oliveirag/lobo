import type { FeedEvent } from '@prisma/client';
import { EmbedBuilder } from 'discord.js';
import { BRAND_COLOR, ERROR_COLOR, SUCCESS_COLOR } from '../../../core/embeds.js';
import { MAX_DETAIL, MAX_TITLE, clip, plain } from './text.js';
import type { DevEventKind } from './types.js';

const LABEL: Record<DevEventKind, string> = {
  'pr.opened': 'Pull request opened',
  'pr.merged': 'Pull request merged',
  'pr.review_requested': 'Review requested',
  'pr.approved': 'Pull request approved',
  'pr.changes_requested': 'Changes requested',
  'workflow.failed': 'Workflow failed',
  'workflow.succeeded': 'Workflow passed',
  'workflow.fixed': 'Back to green',
  'release.published': 'Release published',
  push: 'Pushed',
  'push.default': 'New commits',
  'issue.created': 'Issue created',
  'issue.transitioned': 'Issue moved',
  'issue.done': 'Issue done',
  'issue.assigned': 'Issue assigned',
};

const COLOR: Partial<Record<DevEventKind, number>> = {
  'workflow.failed': ERROR_COLOR,
  'workflow.fixed': SUCCESS_COLOR,
  'pr.approved': SUCCESS_COLOR,
};

/** Without `detailIsSafe`, the details show exactly as they were saved, and links in them don't work. */
export function renderEvent(event: FeedEvent, { detailIsSafe = false } = {}): EmbedBuilder {
  const kind = event.kind as DevEventKind;
  const label = LABEL[kind] ?? event.kind;
  const embed = new EmbedBuilder()
    .setColor(COLOR[kind] ?? BRAND_COLOR)
    .setAuthor({ name: clip(`${label} · ${event.key}`, 256) })
    .setTimestamp(event.createdAt);
  const title = plain(event.title, MAX_TITLE);
  if (title) embed.setTitle(title);
  if (event.url && /^https?:\/\//.test(event.url)) embed.setURL(event.url);
  const detail = event.detail && !detailIsSafe ? plain(event.detail, MAX_DETAIL, { lines: true }) : event.detail;
  if (detail) embed.setDescription(detail);
  return embed;
}
