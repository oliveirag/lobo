import { randomInt } from 'node:crypto';
import { UserError } from '../../../core/errors.js';
import { randomToken } from '../../../core/secrets.js';
import type { Login, Site } from './atlassian.js';

// A manager signs in at Atlassian in a browser, where lobo can't tell who they are on Discord. So lobo's page shows a
// code, and only the manager who started can enter it, in the same server. Until then nothing is saved. That way a link
// sent to someone else can't connect their Jira.

const LASTS_MS = 10 * 60_000;
const CODE_TRIES = 5;
/** Without letters and digits that look alike. */
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

interface Started {
  guildId: string;
  guildName: string;
  userId: string;
  userName: string;
}

export interface SignIn extends Started {
  /** What Atlassian sends back, to find this sign-in again. */
  state: string;
  expiresAt: number;
  /** Set once they signed in at Atlassian. */
  signedIn?: { login: Login; sites: Site[]; code: string; triesLeft: number; codeEntered: boolean };
}

// In memory, so an unfinished login never touches the disk. A restart means starting over.
const byState = new Map<string, SignIn>();
/** One per manager and server. Starting again replaces it. */
const byManager = new Map<string, SignIn>();

const managerKey = ({ guildId, userId }: Pick<Started, 'guildId' | 'userId'>): string => `${guildId}:${userId}`;

function drop(signIn: SignIn): void {
  byState.delete(signIn.state);
  if (byManager.get(managerKey(signIn)) === signIn) byManager.delete(managerKey(signIn));
}

const expired = (signIn: SignIn): boolean => signIn.expiresAt <= Date.now();

/** Forgets every sign-in someone started in this server, logins included. */
export function dropSignIns(guildId: string): void {
  for (const signIn of byManager.values()) if (signIn.guildId === guildId) drop(signIn);
}

export function startSignIn(by: Started): SignIn {
  for (const old of byManager.values()) if (expired(old)) drop(old);
  const previous = byManager.get(managerKey(by));
  if (previous) drop(previous);
  const signIn: SignIn = { ...by, state: randomToken(), expiresAt: Date.now() + LASTS_MS };
  byState.set(signIn.state, signIn);
  byManager.set(managerKey(by), signIn);
  return signIn;
}

/** Finds the sign-in a link belongs to and uses the link up. Null for one that is unknown, used or expired. */
export function useLink(state: string): SignIn | null {
  const signIn = byState.get(state);
  byState.delete(state);
  return signIn && !expired(signIn) ? signIn : null;
}

function newCode(): string {
  const letters = Array.from({ length: 8 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

/** Keeps the login until the manager enters the code this returns. Null when the manager started over in the meantime. */
export function issueCode(signIn: SignIn, login: Login, sites: Site[]): string | null {
  if (byManager.get(managerKey(signIn)) !== signIn) return null;
  const code = newCode();
  signIn.signedIn = { login, sites, code, triesLeft: CODE_TRIES, codeEntered: false };
  signIn.expiresAt = Date.now() + LASTS_MS;
  return code;
}

const startAgain = (why: string): UserError => new UserError(`${why} Run \`/config team jira\` again for a new link.`);

function waiting(guildId: string, userId: string) {
  const signIn = byManager.get(managerKey({ guildId, userId }));
  if (!signIn || expired(signIn)) throw startAgain('You have no Jira sign-in waiting in this server.');
  if (!signIn.signedIn) throw new UserError('Sign in with the **Connect Jira** button first. The page shows you the code at the end.');
  return { signIn, pending: signIn.signedIn };
}

const plain = (code: string): string => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** The sites the manager can connect, once they enter the right code. */
export function enterCode(guildId: string, userId: string, code: string): Site[] {
  const { signIn, pending } = waiting(guildId, userId);
  if (plain(code) !== plain(pending.code)) {
    pending.triesLeft--;
    if (pending.triesLeft > 0) throw new UserError("That isn't the code on the page. Check it and try again.");
    drop(signIn);
    throw startAgain('That was the wrong code too many times.');
  }
  pending.codeEntered = true;
  return pending.sites;
}

/** Ends the sign-in and returns what to save. */
export function pickSite(guildId: string, userId: string, cloudId: string): { site: Site; login: Login } {
  const { signIn, pending } = waiting(guildId, userId);
  const site = pending.sites.find((s) => s.cloudId === cloudId);
  if (!pending.codeEntered || !site) throw startAgain("That choice doesn't belong to your latest sign-in.");
  drop(signIn);
  return { site, login: pending.login };
}
