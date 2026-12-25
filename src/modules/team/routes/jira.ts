import { z } from 'zod';
import { routes } from '../../../core/define.js';
import type { Logger } from '../../../core/log.js';
import type { Env } from '../../../env.js';
import { AtlassianDown, LoginRejected, exchangeCode, listSites } from '../lib/atlassian.js';
import { CALLBACK_PATH, jiraSetup } from '../lib/jiraConnection.js';
import { PAGE_HEADERS, renderPage, type Page } from '../lib/jiraPage.js';
import { issueCode, useLink } from '../lib/jiraSignIn.js';

/** Anyone can open this address, so what doesn't look like Atlassian's answer goes no further. Its codes are about 1,300 long. */
const answer = z.object({ state: z.string().regex(/^[\w-]{43}$/), code: z.string().min(1).max(4096).optional() });

const AGAIN = 'Go back to Discord and run /config team jira again for a new link.';

async function finish(env: Env, log: Logger, query: unknown): Promise<Page & { status: number }> {
  const setup = jiraSetup(env);
  const given = answer.safeParse(query).data;
  const signIn = given && useLink(given.state);
  if (!setup || !signIn) {
    return { status: 400, title: "This link doesn't work anymore", body: ['It was already used, or 10 minutes passed.', AGAIN] };
  }
  if (!given.code) return { status: 400, title: 'Jira is not connected', body: ['The sign-in was cancelled.', AGAIN] };

  try {
    const login = await exchangeCode(setup.app, setup.callback, given.code);
    const sites = await listSites(login);
    if (sites.length === 0) {
      return { status: 400, title: 'No Jira site found', body: ["That Atlassian account doesn't have a Jira site I can read.", AGAIN] };
    }
    const code = issueCode(signIn, login, sites);
    if (!code) return { status: 400, title: 'There is a newer link', body: ['You started again in Discord, so use the latest link there.'] };
    return {
      status: 200,
      title: 'One more step',
      body: [
        `Enter this code in Discord to connect Jira to the server ${signIn.guildName}.`,
        'Press Enter code under my message there. The code lasts 10 minutes.',
        `${signIn.userName} started this in Discord. If that isn't you, close this page and don't share the code with anyone. Nothing is connected until it's entered.`,
      ],
      code,
    };
  } catch (error) {
    if (!(error instanceof AtlassianDown || error instanceof LoginRejected)) throw error;
    log.warn(`team: Jira sign-in failed: ${error.message}`);
    return { status: 502, title: 'Jira is not connected', body: ["Atlassian didn't finish the sign-in.", AGAIN] };
  }
}

export default routes(async (app, { env, log }) => {
  // No HEAD, because it would use the link up without showing anyone the code.
  app.get(CALLBACK_PATH, { exposeHeadRoute: false }, async (request, reply) => {
    const { status, ...page } = await finish(env, log, request.query);
    return reply.code(status).headers(PAGE_HEADERS).send(renderPage(page));
  });
});
