import type { JiraConnection } from '@prisma/client';
import { UserError } from '../../../core/errors.js';
import { log } from '../../../core/log.js';
import { seal, unseal } from '../../../core/secrets.js';
import { saveWhileHere } from '../../../core/serverData.js';
import { prisma } from '../../../db.js';
import type { AtlassianApp, Env } from '../../../env.js';
import { AtlassianDown, LoginRejected, atlassianRequest, renewLogin, type Login, type Site } from './atlassian.js';

/** The Jira a server is connected to. */
export interface JiraSite {
  name: string;
  /** Like "https://acme.atlassian.net". */
  url: string;
  /** Reads a path of Jira's REST API. */
  get(path: string): Promise<unknown>;
}

/** The saved login doesn't work anymore. */
export class NeedsReconnect extends UserError {
  constructor() {
    super("Jira doesn't accept this server's login anymore. Someone with Manage Server needs to reconnect it with `/config team jira`.");
  }
}

export class JiraDown extends UserError {
  constructor() {
    super("Jira isn't answering right now. Try again in a few minutes.");
  }
}

/** An answer lobo didn't expect. */
export class JiraApiError extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    super(`Jira ${path} returned ${status}`);
    this.name = 'JiraApiError';
  }
}

/** Renews a little early, so a login doesn't expire on its way to Jira. */
const EARLY_MS = 60_000;

const owner = (guildId: string): string => `jira:${guildId}`;

/** Where Atlassian sends managers back to. Its app has to list this address. */
export const CALLBACK_PATH = '/connect/jira';

export const UNAVAILABLE = "Connecting Jira isn't available right now. Whoever runs me needs to finish setting it up.";

interface Setup {
  key: Buffer;
  app: AtlassianApp;
  callback: string;
}

/** Null when whoever hosts lobo hasn't set up connecting Jira. */
export function jiraSetup(env: Env): Setup | null {
  if (!env.encryptionKey || !env.atlassian || !env.publicUrl) return null;
  return { key: env.encryptionKey, app: env.atlassian, callback: `${env.publicUrl}${CALLBACK_PATH}` };
}

/** Why a server without Jira doesn't have it, and what someone can do about it. */
export const notConnected = (env: Env): string =>
  jiraSetup(env)
    ? "Jira isn't connected in this server. Someone with Manage Server can connect it with `/config team jira`."
    : UNAVAILABLE;

export const findJira = (guildId: string): Promise<JiraConnection | null> =>
  prisma.jiraConnection.findUnique({ where: { guildId } });

export async function saveJira(env: Env, guildId: string, site: Site, login: Login): Promise<void> {
  const setup = jiraSetup(env);
  if (!setup) throw new UserError(UNAVAILABLE);
  const data = {
    cloudId: site.cloudId,
    siteName: site.name,
    siteUrl: site.url,
    login: seal(setup.key, owner(guildId), JSON.stringify(login)),
  };
  await saveWhileHere(guildId, (tx) => tx.jiraConnection.upsert({ where: { guildId }, create: { guildId, ...data }, update: data }));
}

export async function forgetJira(guildId: string): Promise<void> {
  await prisma.jiraConnection.deleteMany({ where: { guildId } });
}

function openLogin(key: Buffer, connection: JiraConnection): Login {
  const text = unseal(key, owner(connection.guildId), connection.login);
  if (text === null) throw new NeedsReconnect();
  return JSON.parse(text) as Login;
}

/** Logs what Atlassian did and turns it into something to tell a member. */
function explain(error: unknown): unknown {
  if (error instanceof LoginRejected) return new NeedsReconnect();
  if (!(error instanceof AtlassianDown)) return error;
  log.warn(`team: ${error.message}`);
  return new JiraDown();
}

async function renew({ key, app }: Setup, guildId: string, stale: string): Promise<void> {
  const connection = await findJira(guildId);
  if (!connection) return;
  const login = openLogin(key, connection);
  if (login.access !== stale) return;
  // If lobo stops before saving this, the old one still works for 10 minutes. After that a manager has to reconnect.
  const fresh = await renewLogin(app, login.refresh);
  // Only over the login it replaces: a manager may have disconnected or signed in again meanwhile.
  await prisma.jiraConnection.updateMany({
    where: { guildId, login: connection.login },
    data: { login: seal(key, owner(guildId), JSON.stringify(fresh)) },
  });
}

/** Each renewal replaces the last one, so a server only ever has one going. */
const renewals = new Map<string, Promise<void>>();

function renewOnce(setup: Setup, guildId: string, stale: string): Promise<void> {
  const running = renewals.get(guildId);
  if (running) return running;
  const started = renew(setup, guildId, stale).finally(() => renewals.delete(guildId));
  renewals.set(guildId, started);
  return started;
}

/** Null when the server hasn't connected Jira. */
export async function connectedJira(env: Env, guildId: string): Promise<JiraSite | null> {
  const opened = await findJira(guildId);
  if (!opened) return null;
  const setup = jiraSetup(env);
  if (!setup) throw new UserError(UNAVAILABLE);

  // Read again for every request, so disconnecting stops what is still running.
  const currentLogin = async (): Promise<Login> => {
    const connection = await findJira(guildId);
    if (connection?.cloudId !== opened.cloudId) throw new UserError("This server's Jira connection just changed. Try again.");
    return openLogin(setup.key, connection);
  };
  const ask = (login: Login, path: string) =>
    atlassianRequest(`https://api.atlassian.com/ex/jira/${encodeURIComponent(opened.cloudId)}${path}`, {
      headers: { authorization: `Bearer ${login.access}`, accept: 'application/json' },
    });

  return {
    name: opened.siteName,
    url: opened.siteUrl,
    async get(path) {
      try {
        let login = await currentLogin();
        if (login.expiresAt - EARLY_MS < Date.now()) {
          await renewOnce(setup, guildId, login.access);
          login = await currentLogin();
        }
        let answer = await ask(login, path);
        if (answer.status === 401) {
          await renewOnce(setup, guildId, login.access);
          answer = await ask(await currentLogin(), path);
        }
        const { status, body } = answer;
        const plainPath = path.split('?')[0]!;
        if (status === 401) throw new NeedsReconnect();
        if (status === 403) throw new UserError("Whoever connected Jira here can't see this. Give them access to the project in Jira.");
        if (status === 429 || status >= 500) throw new AtlassianDown(`Jira ${plainPath} returned ${status}`);
        if (status !== 200) throw new JiraApiError(status, plainPath);
        return body;
      } catch (error) {
        throw explain(error);
      }
    },
  };
}
