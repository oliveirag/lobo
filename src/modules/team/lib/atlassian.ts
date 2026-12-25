import { z } from 'zod';
import type { AtlassianApp } from '../../../env.js';

/** Read access to boards, sprints, their issues, and people, plus offline access to renew the login. */
const SCOPES = [
  'read:board-scope:jira-software',
  'read:project:jira',
  'read:sprint:jira-software',
  'read:issue-details:jira',
  'read:jql:jira',
  'read:jira-user',
  'offline_access',
];

const TIMEOUT_MS = 10_000;

/** Errors can also be a web page, or nothing at all. */
const JSON_TYPE = /\bjson\b/;

/** What Atlassian calls a login it won't renew: it was revoked, went unused for 90 days, or was already replaced. */
const REJECTED = ['invalid_grant', 'unauthorized_client'];

/** A manager's login at Atlassian. Never log one. */
export interface Login {
  access: string;
  /** Works once: every renewal comes with a new one. */
  refresh: string;
  expiresAt: number;
}

export interface Site {
  cloudId: string;
  name: string;
  /** Like "https://acme.atlassian.net". */
  url: string;
}

/** Atlassian no longer accepts this login, so someone has to sign in again. */
export class LoginRejected extends Error {}

/** Atlassian didn't answer, or refused for a reason a manager can't fix. Safe to log. */
export class AtlassianDown extends Error {}

/** Requests carry logins, so what goes wrong is reported without the request. */
export async function atlassianRequest(url: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: res.status, body: res.ok || JSON_TYPE.test(res.headers.get('content-type') ?? '') ? await res.json() : null };
  } catch (error) {
    throw new AtlassianDown(`Atlassian didn't answer (${(error as Error).name})`);
  }
}

/** Where a manager signs in. Atlassian sends `state` back with them. */
export function signInUrl(app: AtlassianApp, callback: string, state: string): string {
  const query = new URLSearchParams({
    audience: 'api.atlassian.com',
    client_id: app.clientId,
    scope: SCOPES.join(' '),
    redirect_uri: callback,
    state,
    response_type: 'code',
    prompt: 'consent',
  });
  return `https://auth.atlassian.com/authorize?${query}`;
}

const tokens = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number() });
const refusal = z.object({ error: z.string().regex(/^\w{1,40}$/) });

async function getLogin(app: AtlassianApp, grant: Record<string, string>): Promise<Login> {
  const { status, body } = await atlassianRequest('https://auth.atlassian.com/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: app.clientId, client_secret: app.clientSecret, ...grant }),
  });
  const given = tokens.safeParse(body).data;
  if (status === 200 && given) {
    return { access: given.access_token, refresh: given.refresh_token, expiresAt: Date.now() + given.expires_in * 1000 };
  }
  const reason = refusal.safeParse(body).data?.error;
  if (reason && REJECTED.includes(reason)) throw new LoginRejected(`Atlassian rejected a login (${reason})`);
  throw new AtlassianDown(`Atlassian answered a login with ${status} (${reason ?? 'no reason'})`);
}

export const exchangeCode = (app: AtlassianApp, callback: string, code: string): Promise<Login> =>
  getLogin(app, { grant_type: 'authorization_code', code, redirect_uri: callback });

export const renewLogin = (app: AtlassianApp, refresh: string): Promise<Login> =>
  getLogin(app, { grant_type: 'refresh_token', refresh_token: refresh });

const resources = z.array(
  z.object({ id: z.string().min(1).max(100), name: z.string(), url: z.string(), scopes: z.array(z.string()) }),
);

/** The Jira sites a login can read. Atlassian lists other products here too, and can repeat an id. */
export async function listSites(login: Login): Promise<Site[]> {
  const { status, body } = await atlassianRequest('https://api.atlassian.com/oauth/token/accessible-resources', {
    headers: { authorization: `Bearer ${login.access}`, accept: 'application/json' },
  });
  const listed = resources.safeParse(body).data;
  if (status !== 200 || !listed) throw new AtlassianDown(`Atlassian answered the list of sites with ${status}`);
  const jira = listed.filter((r) => r.scopes.includes('read:sprint:jira-software') && URL.canParse(r.url));
  return [...new Map(jira.map((r) => [r.id, { cloudId: r.id, name: r.name || r.url, url: new URL(r.url).origin }])).values()];
}
