import type { SdMember } from '@prisma/client';
import { UserError } from '../../../core/errors.js';
import { prisma } from '../../../db.js';
import { plain } from '../../dev/lib/text.js';

export const MAX_MEMBERS = 25;

const GITHUB_LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;
/** Leaves out what an email may have in theory, but Discord reads as a link or Markdown: slashes, stars, pipes and the like. Underscores are common, so those stay. */
const EMAIL = /^[\p{L}\p{M}\p{N}.!#$%&'+=?^_{}-]{1,64}@(?:[\p{L}\p{M}\p{N}-]{1,63}\.)+[\p{L}\p{M}\p{N}-]{2,63}$/u;
/** The most of an email that's shown, so a full team fits in one message. */
const MAX_EMAIL_SHOWN = 60;
// Jira Cloud accountIds: "712020:<uuid>" or a 24-char hex id.
const ACCOUNT_ID = /^(?:\d+:[0-9a-f-]{36}|[0-9a-f]{24})$/i;

/** Discord's "<...>" around a link turns its preview off, so people paste that too. */
const unwrap = (raw: string): string => raw.trim().replace(/^<(.*)>$/, '$1');

/** Accepts "gui", "@gui", or a pasted profile URL. */
export function normalizeGithubLogin(raw: string): string {
  const login = unwrap(raw)
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
    .replace(/^@/, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
  if (!GITHUB_LOGIN.test(login)) throw new UserError(`"${plain(raw, 100)}" isn't a GitHub username.`);
  return login;
}

/** An email to look up, or an accountId pasted straight from a Jira profile URL. */
export function parseJiraIdentity(raw: string): { jiraEmail: string } | { jiraAccountId: string } {
  const text = unwrap(raw);
  // An accent can be a character of its own, and then Jira wouldn't find the email.
  const email = text.replace(/^mailto:/i, '').normalize('NFC');
  if (EMAIL.test(email)) return { jiraEmail: email.toLowerCase() };
  // Not from inside a Markdown link. Some browsers copy the colon as "%3A".
  const id = text.replace(/^[^[\]()]*\/people\//, '').replace(/[/?#].*$/, '').replace(/%3A/i, ':');
  if (ACCOUNT_ID.test(id)) return { jiraAccountId: id };
  throw new UserError('Use your Jira profile link, or the email you log into Jira with.');
}

export interface LinkPatch {
  githubLogin?: string;
  jiraEmail?: string | null;
  jiraAccountId?: string;
  /** An email without a known Jira account. Saved only for someone who has no account linked. */
  unmatchedEmail?: string;
}

/** Checks and saves in one go, so two commands at once can't undo each other's checks. */
export function linkMember(guildId: string, userId: string, { unmatchedEmail, ...patch }: LinkPatch): Promise<SdMember> {
  return prisma.$transaction(async (tx) => {
    const where = { guildId_userId: { guildId, userId } };
    const existing = await tx.sdMember.findUnique({ where });
    if (!existing && (await tx.sdMember.count({ where: { guildId } })) >= MAX_MEMBERS) {
      throw new UserError(`The team already has ${MAX_MEMBERS} people linked.`);
    }
    if (patch.githubLogin) {
      const taken = await tx.sdMember.findFirst({
        where: { guildId, githubLogin: patch.githubLogin, NOT: { userId } },
      });
      if (taken) throw new UserError(`GitHub ${patch.githubLogin} is already linked to <@${taken.userId}>.`);
    }
    const data = unmatchedEmail && !existing?.jiraAccountId ? { ...patch, jiraEmail: unmatchedEmail } : patch;
    return tx.sdMember.upsert({ where, create: { guildId, userId, ...data }, update: data });
  });
}

export async function unlinkMember(guildId: string, userId: string): Promise<void> {
  const { count } = await prisma.sdMember.deleteMany({ where: { guildId, userId } });
  if (count === 0) throw new UserError(`<@${userId}> isn't on the team.`);
}

export function listMembers(guildId: string): Promise<SdMember[]> {
  return prisma.sdMember.findMany({ where: { guildId }, orderBy: { createdAt: 'asc' } });
}

/** What's saved can be older than the checks above, so the email is shown as plain text. */
export function describeMember(m: SdMember): string {
  const github = m.githubLogin ? `GitHub \`${m.githubLogin}\`` : 'no GitHub';
  const jira = m.jiraAccountId ? 'Jira ✓' : m.jiraEmail ? `Jira ${plain(m.jiraEmail, MAX_EMAIL_SHOWN)} (not matched yet)` : 'no Jira';
  return `<@${m.userId}> · ${github} · ${jira}`;
}

export function describeTeam(members: SdMember[]): string {
  if (members.length === 0) return 'Nobody yet. Link yourself with `/team link`.';
  return members.map(describeMember).join('\n');
}

/** Jira accountId to Discord user id. */
export function byJiraAccount(members: SdMember[]): Map<string, string> {
  return new Map(members.filter((m) => m.jiraAccountId).map((m) => [m.jiraAccountId!, m.userId]));
}
