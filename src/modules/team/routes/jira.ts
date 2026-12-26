import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { routes } from '../../../core/define.js';
import type { Logger } from '../../../core/log.js';
import type { Env } from '../../../env.js';
import { clip } from '../../dev/lib/text.js';
import { AtlassianDown, LoginRejected, exchangeCode, listSites } from '../lib/atlassian.js';
import { CALLBACK_PATH, jiraSetup } from '../lib/jiraConnection.js';
import { PAGE_HEADERS, renderPage, type Page } from '../lib/jiraPage.js';
import { issueCode, useLink } from '../lib/jiraSignIn.js';

/** Anyone can open this address, so what doesn't look like Atlassian's answer goes no further. Its codes are about 1,300 long. */
const answer = z.object({
  state: z.string().regex(/^[\w-]{43}$/),
  code: z.string().min(1).max(4096).optional(),
  /** Why there is no code. */
  error: z.string().regex(/^\w{1,40}$/).optional().catch(undefined),
});

const AGAIN = 'Go back to Discord and run /config team jira again for a new link.';

type Answer = Page & { status: number };

/**
 * Where a browser goes when Atlassian's code may still work. These addresses don't have the code in them, so nobody can
 * be talked into passing it on to someone who then connects their Jira with it.
 */
const WITHOUT_CODE = {
  expired: { status: 400, title: "This link doesn't work anymore", body: ['It was already used, or 10 minutes passed.', AGAIN] },
  failed: { status: 502, title: 'Jira is not connected', body: ["Atlassian didn't finish the sign-in.", AGAIN] },
} satisfies Record<string, Answer>;

async function finish(env: Env, log: Logger, query: unknown): Promise<Answer | keyof typeof WITHOUT_CODE> {
  const setup = jiraSetup(env);
  const given = answer.safeParse(query).data;
  const signIn = given && useLink(given.state);
  if (!setup || !signIn) return 'expired';
  if (!given.code && given.error && given.error !== 'access_denied') {
    log.warn(`team: Jira sign-in failed: Atlassian sent back ${given.error}`);
    return 'failed';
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
        `${signIn.userName} started this in Discord. If that isn't you, close this page and don't share the code with anyone.`,
        // Whoever owns the server picks its name, so it can't be part of a sentence.
        `Server: ${clip(signIn.guildName, 50)}`,
        "To connect Jira, press Enter code under my message in Discord and type it in. The code lasts 10 minutes, and nothing is connected until it's entered.",
      ],
      code,
    };
  } catch (error) {
    if (!(error instanceof AtlassianDown || error instanceof LoginRejected)) throw error;
    log.warn(`team: Jira sign-in failed: ${error.message}`);
    return 'failed';
  }
}

const show = (reply: FastifyReply, { status, ...page }: Answer) => reply.code(status).headers(PAGE_HEADERS).send(renderPage(page));

export default routes(async (app, { env, log }) => {
  // No HEAD, because it would use the link up without showing anyone the code.
  app.get(CALLBACK_PATH, { exposeHeadRoute: false }, async (request, reply) => {
    const result = await finish(env, log, request.query);
    // Without the empty fragment, a browser would keep the one it came with.
    if (typeof result === 'string') return reply.headers(PAGE_HEADERS).redirect(`${CALLBACK_PATH}/${result}#`, 303);
    return show(reply, result);
  });
  for (const [name, page] of Object.entries(WITHOUT_CODE)) {
    app.get(`${CALLBACK_PATH}/${name}`, async (_request, reply) => show(reply, page));
  }
});
